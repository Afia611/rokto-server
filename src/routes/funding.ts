import express, { Router } from "express";
import { randomBytes } from "node:crypto";
import type { Db } from "mongodb";
import { z } from "zod";
import { fundingCollection, parseAmount, type FundingGateway } from "../lib/funding.js";
import { HttpError, notFound, forbidden } from "../lib/http-error.js";
import { createRequireAuth, getAuthenticatedUser, requireActive } from "../middleware/auth.js";

const checkoutSchema = z.object({
  amount: z.number().int().min(10).max(500000),
  phone: z.string().trim().regex(/^\+?[0-9]{10,15}$/),
}).strict();
const idSchema = z.string().regex(/^RK[a-f0-9]{24}$/);
const callbackSchema = z.object({ tran_id:idSchema, val_id:z.string().min(1).max(100) });
export function createFundingRouter(db:Db, clientUrl:string, gateway:FundingGateway|null) {
  const router=Router();
  const auth=createRequireAuth(db);
  const collection=()=>fundingCollection(db);
  const checkoutLimits=new Map<string,number>();
  let checkoutWindow=0;
  const parseForm=express.urlencoded({extended:false,limit:"16kb"});
  const redirectUrl=(id:string, result:string)=>clientUrl+"/funding?"+new URLSearchParams({transaction:id,returned:result});
  async function settle(body:unknown){
    const parsed=callbackSchema.safeParse(body);
    if(!parsed.success)throw new HttpError(400,"INVALID_PAYMENT_CALLBACK","Invalid payment callback.");
    if(!gateway)throw new HttpError(503,"FUNDING_UNAVAILABLE","Sandbox payment is not configured.");
    const {tran_id:tranId,val_id:valId}=parsed.data;
    const stored=await collection().findOne({tranId});
    if(!stored)throw notFound("Transaction not found.","PAYMENT_NOT_FOUND");
    // A callback never marks success on its own: verify via the provider server.
    const result=await gateway.validate(valId);
    if(!["VALID","VALIDATED"].includes(String(result.status)) ||
      result.tran_id!==tranId || result.val_id!==valId ||
      result.currency!=="BDT" || parseAmount(result.amount)!==stored.amount){
      throw new HttpError(400,"PAYMENT_VALIDATION_FAILED","Payment could not be verified.");
    }
    const paid=String(result.risk_level)==="0";
    // Only unconfirmed rows can be updated. Retries and simultaneous callbacks
    // cannot duplicate a payment or overwrite an already verified payment.
    await collection().findOneAndUpdate({tranId,status:{$ne:"paid"}},{
      $set:{status:paid?"paid":"review",paidAt:paid?new Date():null},
    },{returnDocument:"after"});
    return tranId;
  }

  router.post("/success",parseForm,async(req,res)=>{
    const id=idSchema.safeParse(req.body?.tran_id);
    try{const tranId=await settle(req.body);res.redirect(303,redirectUrl(tranId,"success"));}
    catch{res.redirect(303,redirectUrl(id.success?id.data:"","unverified"));}
  });
  router.post("/ipn",parseForm,async(req,res)=>{
    await settle(req.body);
    res.json({received:true});
  });
  // Fail/cancel notifications are UI hints only. They are unauthenticated and
  // must never overwrite paid status. An eventual verified IPN can settle them.
  for(const result of ["fail","cancel"]){
    router.post("/"+result,parseForm,(req,res)=>{
      const id=idSchema.safeParse(req.body?.tran_id);
      res.redirect(303,redirectUrl(id.success?id.data:"",result));
    });
  }

  router.use(auth,requireActive);
  router.get("/",async(req,res)=>{
    const parsed=z.coerce.number().int().min(1).max(10000).default(1).safeParse(req.query.page);
    if(!parsed.success)throw new HttpError(400,"VALIDATION_ERROR","Invalid page.");
    const filter={status:"paid" as const};
    const total=await collection().countDocuments(filter);
    const limit=15;
    const totalPages=Math.max(1,Math.ceil(total/limit));
    const page=Math.min(totalPages,parsed.data);
    const docs=await collection().find(filter).sort({paidAt:-1,_id:-1}).skip((page-1)*limit).limit(limit).toArray();
    res.setHeader("Cache-Control","no-store");
    res.json({funds:docs.map(doc=>({id:doc.tranId,name:doc.name,amount:doc.amount,currency:doc.currency,paidAt:doc.paidAt})),pagination:{page,limit,total,totalPages}});
  });

  router.post("/checkout",async(req,res)=>{
    if(!gateway)throw new HttpError(503,"FUNDING_UNAVAILABLE","Sandbox payment is not configured.");
    const parsed=checkoutSchema.safeParse(req.body);
    if(!parsed.success)throw new HttpError(400,"VALIDATION_ERROR","Enter 10–500,000 whole BDT and a valid phone number.");
    const user=getAuthenticatedUser(req);
    const now=Date.now();
    if(now-checkoutWindow>=60000){checkoutWindow=now;checkoutLimits.clear();}
    const attempts=checkoutLimits.get(user.id)??0;
    if(attempts>=5||checkoutLimits.size>=1000)throw new HttpError(429,"RATE_LIMIT","Please wait a minute before another checkout.");
    checkoutLimits.set(user.id,attempts+1);
    const transaction={
      tranId:"RK"+randomBytes(12).toString("hex"),
      userId:user.id, name:user.name, amount:parsed.data.amount,
      currency:"BDT" as const,status:"pending" as const,
      createdAt:new Date(), paidAt:null,
    };
    await collection().insertOne(transaction);
    const checkoutUrl=await gateway.checkout({transaction,user,phone:parsed.data.phone});
    res.status(201).json({transaction:transaction.tranId,checkoutUrl});
  });

  router.get("/transaction/:id", async(req,res)=>{
    const parsed=idSchema.safeParse(req.params.id);
    if(!parsed.success)throw notFound("Transaction not found.","PAYMENT_NOT_FOUND");
    const transaction=await collection().findOne({tranId:parsed.data});
    if(!transaction)throw notFound("Transaction not found.","PAYMENT_NOT_FOUND");
    const user=getAuthenticatedUser(req);
    if(user.id!==transaction.userId&&user.role!=="admin")throw forbidden();
    res.setHeader("Cache-Control","no-store");
    res.json({transaction:{id:transaction.tranId,status:transaction.status,amount:transaction.amount,currency:transaction.currency,paidAt:transaction.paidAt}});
  });
  return router;
}

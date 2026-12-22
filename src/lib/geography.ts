import { GEOCODE } from "./geocode-data.js";

const districtMap = new Map(GEOCODE.map(d => [d.value, new Set(d.upazilas.map(u => u.value))]));

export function isValidDistrictName(value: string): boolean {
  return districtMap.has(value.trim());
}

export function isValidUpazilaForDistrict(upazila: string, district: string): boolean {
  return districtMap.get(district.trim())?.has(upazila.trim()) ?? false;
}

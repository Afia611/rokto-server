import { GEOCODE } from "./geocode-data.js";

/** Same repository-sourced locations and stable storage values as the client. */
const districtMap = new Map(GEOCODE.map(d => [d.value, new Set(d.upazilas.map(u => u.value))]));

export function isValidDistrictName(value: string): boolean {
  return districtMap.has(value.trim());
}

export function isValidUpazilaForDistrict(upazila: string, district: string): boolean {
  return districtMap.get(district.trim())?.has(upazila.trim()) ?? false;
}

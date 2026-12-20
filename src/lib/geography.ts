import {
  isUpazila,
  isValidDistrict,
} from "@bangladeshi/bangladesh-address";

/**
 * Bangladesh geography validation backed by @bangladeshi/bangladesh-address
 * (64 districts, 496 upazilas). The same package powers the client selectors,
 * so values accepted by the form are accepted by the API.
 */
export function isValidDistrictName(value: string): boolean {
  return isValidDistrict(value.trim());
}

export function isValidUpazilaForDistrict(
  upazila: string,
  district: string,
): boolean {
  return isUpazila(upazila.trim(), district.trim());
}

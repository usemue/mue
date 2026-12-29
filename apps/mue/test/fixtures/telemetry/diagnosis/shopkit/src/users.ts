// Customer profiles.
import type { AddressRecord, UserRecord } from "./api";
import { formatPostal } from "./format";
import type { Address, User } from "./types";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function addressFromRecord(record: AddressRecord): Address {
  return {
    line1: record.street,
    city: record.city,
    region: record.region,
    postal: formatPostal(record.postal_code, record.country),
    country: record.country,
  };
}

export function addressToRecord(address: Address): AddressRecord {
  return {
    street: address.line1,
    city: address.city,
    region: address.region,
    postal_code: address.postal,
    country: address.country,
  };
}

export function userFromRecord(record: UserRecord): User {
  const user: User = { id: record.id, name: record.full_name, email: record.email, tier: record.tier, points: record.points };
  return record.shipping_address ? { ...user, address: addressFromRecord(record.shipping_address) } : user;
}

export interface ProfileForm {
  readonly name: string;
  readonly email: string;
}

export function profileErrors(form: ProfileForm): string[] {
  const errors: string[] = [];
  if (form.name.trim().length < 2) errors.push("Enter your name.");
  if (!EMAIL.test(form.email.trim())) errors.push("Enter a valid email address.");
  return errors;
}

export function cleanProfile(form: ProfileForm): ProfileForm {
  return { name: form.name.trim(), email: form.email.trim().toLowerCase() };
}

export function tierLabel(user: User): string {
  return user.tier === "gold" ? "Gold member" : "Member";
}

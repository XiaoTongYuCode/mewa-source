import test from "node:test";
import assert from "node:assert/strict";
import { parseLoginAccount } from "../../account-identity.js";

test("mainland phone formats resolve to one identity and emails keep their original namespace", () => {
  for (const value of ["13800138000", "+8613800138000", "+86 138 0013 8000", "0086 (138) 0013-8000"])
    assert.deepEqual(parseLoginAccount(value), { kind: "phone", value: "+8613800138000" });
  assert.deepEqual(parseLoginAccount(" Alice+test@Example.COM "), { kind: "email", value: "alice+test@example.com" });
  assert.deepEqual(parseLoginAccount("13800138000@example.test"), { kind: "email", value: "13800138000@example.test" });
  for (const value of [null, 13800138000, "", "123456", "+1 415 555 1234", "+852 91234567", "12800138000", "138001380001", "8613800138000", "++8613800138000", "138\n00138000", "missing@", "a@localhost", "a\r\nBcc:b@example.com"])
    assert.equal(parseLoginAccount(value), null, String(value));
});

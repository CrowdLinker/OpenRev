import { describe, expect, it } from "vitest";
import { holdsPersonal, isPersonal, withoutPeople } from "../src/server/lib/link-privacy";

describe("what a share link never says", () => {
  it("knows goal properties about a person by their name", () => {
    for (const key of ["email", "E-Mail", "user_email", "contactEmail", "mail", "name", "Full name", "firstName", "last_name", "customer_name", "username", "phone", "phone_number", "mobile", "address", "billing_address", "zip", "birthday", "date_of_birth", "user_id", "customerId", "uid", "ip", "Téléfono", "prénom"]) {
      expect(isPersonal(key), key).toBe(true);
    }
    for (const key of ["plan", "plan_name", "product_name", "form_name", "file", "price", "country", "city", "video_id", "page", "method", "step", "iphone_model", "headphones", "tip", "team_size", "mailing", "length"]) {
      expect(isPersonal(key), key).toBe(false);
    }
  });

  it("sees them in a value that's an object, also one that was cut off", () => {
    expect(['{"plan":"pro","name":"Jane Doe"}', '[{"user_email":"x"}]', '{"phone":"+1 555', '{"a":{"first_name":"Jane"'].map(holdsPersonal)).toEqual([true, true, true, true]);
    expect(['{"plan":"pro"}', "name: Pro", '"name": x', '{"plan":"name"}'].map(holdsPersonal)).toEqual([false, false, false, false]);
  });

  it("takes addresses out of every text, at any depth, and leaves the rest alone", () => {
    expect(withoutPeople({ rows: [{ value: "/a/jane@x.example/b", n: 3, ok: true, none: null }], "jane@x.example": ["hi jane%40x.example", "medium.com/@jane", "logo@2"] })).toEqual({
      rows: [{ value: "/a/[email]/b", n: 3, ok: true, none: null }],
      "[email]": ["hi [email]", "medium.com/@jane", "logo@2"],
    });
  });
});

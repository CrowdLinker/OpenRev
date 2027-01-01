/**
 * What a share link never says: who someone is. Every answer under /api/share goes through `withoutPeople` on its way
 * out (routes/share-links.ts), and filters on a link only know what its viewer sees: `hiddenFilter` turns a page that reads
 * "/unsubscribe/[email]" back into all the pages behind it, and never tells whether a given address is among them.
 */
import type { SqlValue } from "../db/types";
import { withoutEmails } from "./plain";

/** What stands in the place of an email address. */
export const HIDDEN_EMAIL = "[email]";

/** A copy of an answer with the email addresses taken out of every text in it. */
export function withoutPeople(v: unknown): unknown {
  if (typeof v === "string") return withoutEmails(v);
  if (Array.isArray(v)) return v.map(withoutPeople);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [withoutEmails(k), withoutPeople(x)]));
}

const WHOSE = "(?:your|my|user|customer|client|visitor|member|contact|buyer|person|lead|guest|recipient|owner|account|billing|shipping)";
/** Names of goal properties that hold a person's details, without spaces, dots, dashes and capitals. "plan_name" isn't one. */
const PERSONAL = new RegExp(
  [
    "e?mail(?:address)?$",
    "email",
    "(?<!i|head)phone",
    "^(?:mobile|cell|tel|whatsapp|fax)(?:number|no)?$",
    `^${WHOSE}?(?:first|last|middle|full|given|family|sur|user|nick|display|real)?names?$`,
    `^${WHOSE}?(?:street|home|postal)?address(?:line)?\\d?$`,
    "^(?:street|postcode|postalcode|zip|zipcode)$",
    "birth|^dob$",
    `^(?:${WHOSE}|session|device)(?:uu)?id$|^u(?:u|ser)?id$`,
    "^ip(?:address)?$|^ipv[46]$",
    "password|passport|^ssn$|^iban$|taxid",
    // The same in a few other languages
    "^(?:vorname|nachname|telefon|handy|adresse|nombre|apellidos?|telefono|correo|direccion|nom|prenom|courriel|cognome|indirizzo)$",
  ].join("|"),
);
export const isPersonal = (property: string) => PERSONAL.test(property.normalize("NFD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""));
/** A property's value can be an object as JSON, cut off at some length: whether a person's details are in it. */
export const holdsPersonal = (value: string) => /^\s*[[{]/.test(value) && [...value.matchAll(/"((?:[^"\\]|\\.)+)"\s*:/g)].some((m) => isPersonal(m[1]));

interface Part {
  sql: string;
  params: SqlValue[];
}

const count = (text: string, char: string) => text.split(char).length - 1;
const like = (...parts: string[]) => `%${parts.map((p) => p.replace(/[\\%_]/g, "\\$&")).join("%")}%`;
/** Both ways an address writes its @. */
const readable = (v: string) => v.replaceAll("%40", "@");

/** What's around the hidden addresses of a text, or null when nobody can have been shown it: then it's a guess at one. */
function around(v: string): string[] | null {
  const parts = v.split(HIDDEN_EMAIL);
  const possible = withoutEmails(parts.join("x@x.xx")) === v && !parts.slice(1).some((p) => /^\.?[\p{L}\p{N}-]/u.test(p));
  return possible ? parts.map(readable) : null;
}

/**
 * A filter of a share link's viewer. `values` have no addresses in them (`withoutEmails`). A "contains" looks at what's
 * before and after an address in a page's path, as part of an address must not be found.
 */
export function hiddenFilter(col: string, op: "is" | "contains", values: string[]): Part {
  const text = `REPLACE(${col}, '%40', '@')`;
  const times = (char: string) => `LENGTH(${text}) - LENGTH(REPLACE(${text}, '${char}', ''))`;
  const any: string[] = [];
  const params: SqlValue[] = [];
  const or = (sql: string, ...values: SqlValue[]) => {
    any.push(sql);
    params.push(...values);
  };
  if (op === "is") {
    or(`${col} IN (${values.map(() => "?").join(", ")})`, ...values);
    for (const v of values) {
      const parts = v.includes(HIDDEN_EMAIL) ? around(v) : null;
      if (!parts) continue;
      const [first, last] = [parts[0], parts[parts.length - 1]];
      const [before, after] = [[...first].length, [...last].length];
      const shown = parts.join("@");
      or(
        `(SUBSTR(${text}, 1, ${before}) = ? AND SUBSTR(${text}, LENGTH(${text}) - ${after} + 1) = ? AND LENGTH(${text}) >= ${before + after + 6}` +
          `${["@", "/", "&"].map((char) => ` AND ${times(char)} = ${count(shown, char)}`).join("")})`,
        first,
        last,
      );
    }
  } else {
    const low = `LOWER(${text})`;
    const one = `${times("@")} = 1`;
    // "/@jane" is a name on a website like Medium, and is shown.
    const open = `(${text} NOT LIKE '%@%' OR (${one} AND ${text} LIKE '%/@%'))`;
    for (const value of values) {
      const v = readable(value.toLowerCase());
      or(`(${open} AND ${low} LIKE ? ESCAPE '\\')`, like(v));
      if (value.includes(HIDDEN_EMAIL)) {
        const parts = around(value.toLowerCase());
        if (parts?.length === 2) or(`(${one} AND ${low} LIKE ? ESCAPE '\\')`, like(parts[0], "@", parts[1]));
      } else {
        or(
          `(${one} AND (${low} LIKE ? ESCAPE '\\' OR ${low} LIKE ? ESCAPE '\\'))`,
          v.endsWith("/") ? like(v, "@") : like(v, "/", "@"),
          v.startsWith("/") ? like("@", v) : like("@", "/", v),
        );
      }
    }
  }
  return { sql: `(${any.join(" OR ")})`, params };
}

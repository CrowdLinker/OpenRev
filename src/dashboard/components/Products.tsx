import { Info, PackageX } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api";
import { timeAgo } from "../lib/format";
import type { Integration, ProviderInfo } from "./OneKey";
import { Button, ErrorBox } from "./ui";

interface Listed {
  id: string;
  name?: string | null;
  archived?: boolean;
}

const idsIn = (value: string) => value.split(/[\s,]+/).filter(Boolean);
const sameList = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => [...new Set(idsIn(v))].sort().join());
  return x === y;
};

/** "Products to count": pasted ids, or picked by name when OpenRev has a key to list them with. */
export function ProductsInput({
  siteId,
  provider,
  label,
  placeholder,
  value,
  saved,
  onChange,
  from,
  keyHint,
}: {
  siteId: string;
  provider: ProviderInfo;
  label: string;
  placeholder?: string;
  value: string;
  /** What's stored now, on a connection that exists. */
  saved?: string;
  onChange: (value: string) => void;
  /** Where the key comes from, or null without one. */
  from: { key?: string; integration_id?: string; config?: Record<string, string> } | null;
  keyHint: string;
}) {
  const [loaded, setLoaded] = useState<{ products: Listed[]; more: boolean; source: string } | null>(null);
  // Another key or environment has other products, so what was read with the one before isn't shown any more.
  const source = JSON.stringify([from?.key, from?.integration_id, ...[provider.oneKey?.field, ...(provider.oneKey?.sets ?? [])].map((f) => from?.config?.[f ?? ""])]);
  const list = loaded?.source === source ? loaded : null;
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const ids = idsIn(value);
  const picked = (id: string) => ids.includes(id);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const read: { products: Listed[]; more: boolean } = await api(`/api/sites/${siteId}/integrations/products`, { body: { provider: provider.id, ...from } });
      setLoaded({ ...read, source });
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };

  const words = search.trim().toLowerCase();
  const shown = (list?.products ?? [])
    .filter((p) => !words || `${p.name ?? ""} ${p.id}`.toLowerCase().includes(words))
    // Old ones last: they still matter for past sales.
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived));
  const elsewhere = list ? ids.filter((id) => !list.products.some((p) => p.id === id)) : [];

  return (
    <div className="space-y-2">
      {list ? (
        <>
          {list.products.length > 8 && <input className="input" type="search" value={search} placeholder="Search products" aria-label="Search products" onChange={(e) => setSearch(e.target.value)} />}
          <ul className="max-h-60 divide-y divide-zinc-100 overflow-y-auto rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800" aria-label={label}>
            {shown.map((p) => (
              <li key={p.id}>
                <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-sm hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                  <input type="checkbox" className="mt-1" checked={picked(p.id)} onChange={(e) => onChange((e.target.checked ? [...ids, p.id] : ids.filter((x) => x !== p.id)).join("\n"))} />
                  <span className="min-w-0">
                    <span className="block break-words">
                      {p.name || p.id}
                      {p.archived && <span className="text-xs text-zinc-500"> · archived</span>}
                    </span>
                    {p.name && <span className="block truncate font-mono text-xs text-zinc-500">{p.id}</span>}
                  </span>
                </label>
              </li>
            ))}
            {!shown.length && <li className="px-3 py-2 text-sm text-zinc-500">{list.products.length ? "No product matches." : `There are no products in this ${provider.name} account.`}</li>}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
            <span>
              {ids.length ? `${ids.length} picked` : "None picked: every product counts"}
              {elsewhere.length > 0 && `. Not in this list: ${elsewhere.join(", ")}`}
              {list.more && ". You have more products than fit here. Paste the ids of the others."}
            </span>
            <Button size="sm" variant="ghost" type="button" onClick={() => setLoaded(null)}>
              Paste ids instead
            </Button>
          </div>
        </>
      ) : (
        <>
          <textarea className="input min-h-[64px] font-mono text-xs" value={value} placeholder={placeholder} aria-label={label} onChange={(e) => onChange(e.target.value)} />
          {provider.listsProducts &&
            (from ? (
              <Button size="sm" type="button" loading={busy} onClick={load}>
                Pick from your products
              </Button>
            ) : (
              <p className="text-xs text-zinc-500">{keyHint}</p>
            ))}
        </>
      )}
      <ErrorBox error={error} />
      {saved !== undefined && !sameList(value, saved) && (
        <div className="flex gap-2 rounded-lg bg-zinc-50 px-3 py-2 text-sm text-zinc-600 dark:bg-zinc-800/50 dark:text-zinc-400" role="status">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-zinc-400" aria-hidden />
          <p>
            This counts from now on. Sales that are stored already stay as they are, and their refunds still count.
            {provider.supportsImport && " Import history brings in past sales of products you add."}
          </p>
        </div>
      )}
    </div>
  );
}

/** On a connection in Settings: a new product that nobody listed would otherwise be missing without a word. */
export function LeftOutSale({ siteId, integration: i, provider, onChange }: { siteId: string; integration: Integration; provider: ProviderInfo; onChange: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  if (!i.left_out) return null;
  const { at, products } = i.left_out;

  const add = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await api(`/api/sites/${siteId}/integrations/${i.id}`, { method: "PATCH", body: { add_product: id } });
      onChange();
    } catch (err) {
      setError(err);
    }
    setBusy(null);
  };

  return (
    <div className="mt-2 space-y-1.5 text-xs text-zinc-600 dark:text-zinc-400">
      <div className="flex items-start gap-1.5">
        <PackageX className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden />
        <div className="min-w-0 space-y-1.5">
          <p className="break-words">
            Last sale left out: {products.length ? <b className="font-medium">{products.map((p) => p.name || p.id).join(" + ")}</b> : "one without a product"} ({timeAgo(at)}).{" "}
            {products.length ? "It isn't in Products to count." : "Nothing shows that it was sold on this website."}
          </p>
          {products.map((p) => (
            <Button key={p.id} size="sm" loading={busy === p.id} disabled={!!busy} onClick={() => add(p.id)}>
              {products.length > 1 ? `Count ${p.name || p.id}` : "Count this product"}
            </Button>
          ))}
          {products.length > 0 && provider.supportsImport && <p className="text-zinc-500">To add this sale too, import your history afterwards.</p>}
        </div>
      </div>
      <ErrorBox error={error} />
    </div>
  );
}

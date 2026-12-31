import { useState, useEffect, useCallback } from "react";
import { Copy } from "lucide-react";
import LoadError from "@/components/LoadError";
import { toast, confirmDialog } from "@/lib/feedback";
import { cn } from "@/lib/utils";
import {
  createServiceKey, listAdminGroups, listServiceKeys, revokeServiceKey,
  type AdminGroupOption, type ServiceKey, type ServiceKeyCreated,
} from "@/api/adminServiceKeys";

// ── Helpers ──────────────────────────────────────────────────────────────────

const NAME_MAX = 60;

const INPUT_CLASS = "w-full border border-outline-variant/15 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary";

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function errorDetail(err: unknown, fallback: string): unknown {
  return (err as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail ?? fallback;
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function AdminServiceKeys() {
  const [keys, setKeys] = useState<ServiceKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [groupOptions, setGroupOptions] = useState<AdminGroupOption[]>([]);
  const [groupTotal, setGroupTotal] = useState(0);
  // Every group seen so far, so a search does not lose names the list needs
  const [groupNames, setGroupNames] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");

  const [name, setName] = useState("");
  const [group, setGroup] = useState<AdminGroupOption | null>(null);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  // The secret lives only here: it is gone on "Done" and when the page unmounts
  const [created, setCreated] = useState<ServiceKeyCreated | null>(null);

  const load = useCallback(() => {
    return listServiceKeys()
      .then((items) => {
        setKeys([...items].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)));
        setLoadError(null);
      })
      .catch((err: unknown) => {
        const detail = errorDetail(err, "Failed to load service keys");
        setLoadError(typeof detail === "string" ? detail : "Failed to load service keys");
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    let stale = false;
    const timer = setTimeout(() => {
      listAdminGroups(search.trim())
        .then((r) => {
          if (stale) return;
          setGroupOptions(r.items);
          setGroupTotal(r.total);
          setGroupNames((prev) => ({ ...prev, ...Object.fromEntries(r.items.map((g) => [g.id, g.name])) }));
        })
        .catch((err: unknown) => { if (!stale) toast.error(errorDetail(err, "Failed to load groups")); });
    }, search ? 300 : 0);
    return () => { stale = true; clearTimeout(timer); };
  }, [search]);

  // Keep the chosen group selectable when a later search leaves it out
  const options = group && !groupOptions.some((g) => g.id === group.id) ? [group, ...groupOptions] : groupOptions;
  const trimmedName = name.trim();
  const canCreate = trimmedName.length >= 1 && trimmedName.length <= NAME_MAX && group !== null && !creating;

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!canCreate || !group) return;
    setCreating(true);
    try {
      setCreated(await createServiceKey({ name: trimmedName, group_id: group.id }));
      setName("");
      setGroup(null);
      await load();
    } catch (err: unknown) {
      toast.error(errorDetail(err, "Failed to create service key"));
    } finally { setCreating(false); }
  }

  async function handleCopy() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.key);
      toast.success("Key copied");
    } catch { toast.error("Could not copy. Select the key and copy it yourself."); }
  }

  async function handleRevoke(key: ServiceKey) {
    if (!await confirmDialog({ message: `Revoke "${key.name}"?\n\nAnything using this key stops working at once.`, destructive: true, confirmLabel: "Revoke" })) return;
    setRevokingId(key.id);
    try {
      await revokeServiceKey(key.id);
      await load();
    } catch (err: unknown) {
      toast.error(errorDetail(err, "Failed to revoke service key"));
    } finally { setRevokingId(null); }
  }

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-on-surface">Service keys</h1>
        <p className="text-sm text-on-surface-variant mt-0.5">
          A service key lets one shared bot account use this group through the Chia MCP server without signing in. It can reach only that group, and can change or delete only what it created. Creating the first key for a group adds a member with the key's name.
        </p>
      </div>

      <div className="space-y-4">
        {created && (
          <section aria-labelledby="new-key-title" className="bg-primary-container/20 rounded-2xl border border-primary p-5 space-y-3">
            <h2 id="new-key-title" className="text-base font-bold text-on-surface">New key for {created.name}</h2>
            <p role="alert" className="text-sm font-semibold text-on-surface">Copy this key now. It will not be shown again.</p>
            <code className="block select-all break-all text-sm bg-surface-container-lowest rounded-lg px-3 py-2.5 text-on-surface">{created.key}</code>
            <div className="flex gap-2">
              <button type="button" onClick={handleCopy} className="inline-flex items-center gap-2 bg-primary hover:bg-primary-dim text-on-primary px-4 py-2 rounded-lg text-sm font-semibold">
                <Copy size={14} />Copy
              </button>
              <button type="button" onClick={() => setCreated(null)} className="border border-outline-variant/15 text-on-surface px-4 py-2 rounded-lg text-sm hover:bg-surface-container">Done</button>
            </div>
          </section>
        )}

        <form onSubmit={handleCreate} className="bg-surface-container-lowest rounded-2xl border border-outline-variant/15 p-5 space-y-3">
          <h2 className="text-base font-bold text-on-surface">Create a key</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="service-key-name" className="block text-sm font-medium text-on-surface-variant mb-1">Name</label>
              <input id="service-key-name" type="text" required maxLength={NAME_MAX} placeholder="Agent Fleet" value={name}
                onChange={(e) => setName(e.target.value)} className={INPUT_CLASS} />
            </div>
            <div className="space-y-2">
              <label htmlFor="service-key-group" className="block text-sm font-medium text-on-surface-variant mb-1">Group</label>
              <input type="search" aria-label="Search groups by name" placeholder="Search by group name..." value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} className={INPUT_CLASS} />
              <select id="service-key-group" required value={group?.id ?? ""}
                onChange={(e) => setGroup(options.find((g) => g.id === e.target.value) ?? null)} className={INPUT_CLASS}>
                <option value="">Select a group</option>
                {options.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
              {groupTotal > groupOptions.length && (
                <p className="text-xs text-outline">Showing {groupOptions.length} of {groupTotal} groups. Search to find others.</p>
              )}
            </div>
          </div>
          <button type="submit" disabled={!canCreate} className="bg-primary hover:bg-primary-dim disabled:opacity-60 text-on-primary px-4 py-2 rounded-lg text-sm font-semibold">
            {creating ? "Creating..." : "Create key"}
          </button>
        </form>

        {loadError && <LoadError compact={keys.length > 0} message={loadError} onRetry={load} />}

        {(loading || keys.length > 0 || !loadError) && (
          <div className="bg-surface-container-lowest rounded-2xl border border-outline-variant/15 overflow-hidden">
            {loading ? (
              <div className="flex justify-center py-10"><div className="w-6 h-6 border-2 border-primary border-t-transparent rounded-full animate-spin" /></div>
            ) : keys.length === 0 ? (
              <p className="text-center text-outline text-sm py-10">No service keys yet</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm min-w-[720px]">
                  <thead>
                    <tr className="bg-surface border-b border-outline-variant/10">
                      {["Name", "Group", "Key", "Created", "Last used", "Status"].map((heading) => (
                        <th key={heading} className="text-left px-4 py-3 font-medium text-on-surface-variant">{heading}</th>
                      ))}
                      <th className="px-4 py-3" />
                    </tr>
                  </thead>
                  <tbody>
                    {keys.map((key) => (
                      <tr key={key.id} className="border-b border-outline-variant/10 last:border-0">
                        <td className="px-4 py-3 font-medium text-on-surface">{key.name}</td>
                        <td className="px-4 py-3 text-on-surface-variant">{groupNames[key.group_id] ?? key.group_id}</td>
                        <td className="px-4 py-3"><code className="text-xs bg-surface-container px-2 py-0.5 rounded text-on-surface-variant">{key.key_prefix}…</code></td>
                        <td className="px-4 py-3 text-outline">{formatDate(key.created_at)}</td>
                        <td className="px-4 py-3 text-outline">{key.last_used_at ? formatDate(key.last_used_at) : "never"}</td>
                        <td className="px-4 py-3">
                          <span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium",
                            key.revoked_at ? "bg-surface-container text-on-surface-variant" : "bg-primary-container/30 text-primary")}>
                            {key.revoked_at ? `Revoked ${formatDate(key.revoked_at)}` : "Active"}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right">
                          {!key.revoked_at && (
                            <button type="button" onClick={() => handleRevoke(key)} disabled={revokingId === key.id}
                              aria-label={`Revoke ${key.name}`}
                              className="px-3 py-1.5 rounded-lg text-sm font-medium text-error hover:bg-error-container/20 disabled:opacity-50">
                              Revoke
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

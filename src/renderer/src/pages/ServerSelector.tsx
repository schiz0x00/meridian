import { useMemo, useState } from "react";
import { Search, Server } from "lucide-react";
import type { ServerSnapshot } from "@shared/types";
import { Input } from "../components/ui/Input";
import { EmptyState } from "../components/ui/EmptyState";
import { StatusDot } from "../components/ui/StatusDot";
import { useUiStore } from "../state/ui";

export interface ServerSelectorProps {
  servers: ServerSnapshot[];
  selectedId?: string | null;
  onSelect: (id: string) => void;
  /** accessible label */
  label?: string;
}

/** Left rail server picker with search + recents. */
export function ServerSelector({
  servers,
  selectedId,
  onSelect,
  label = "Server",
}: ServerSelectorProps) {
  const [query, setQuery] = useState("");
  const recent = useUiStore((s) => s.recentServers);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [servers, query]);

  const recentServers = recent
    .map((id) => servers.find((s) => s.id === id))
    .filter((s): s is ServerSnapshot => Boolean(s));

  if (servers.length === 0) {
    return (
      <div className="server-picker">
        <EmptyState
          compact
          icon={<Server size={22} />}
          title="No servers yet"
          testId="server-selector-empty"
          body="Add a server to pick it here."
        />
      </div>
    );
  }

  return (
    <aside className="server-picker" aria-label={label}>
      <div className="server-picker__search">
        <Search size={14} aria-hidden="true" />
        <Input
          type="search"
          placeholder="Search…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label={`Search ${label.toLowerCase()}`}
        />
      </div>

      {recentServers.length > 0 && query.trim() === "" && (
        <div className="server-picker__section">
          <div className="micro-label">Recents</div>
          {recentServers.map((s) => (
            <PickerItem
              key={s.id}
              server={s}
              selected={s.id === selectedId}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}

      <div className="server-picker__section">
        <div className="micro-label">All servers</div>
        {filtered.length === 0 ? (
          <p className="muted small">No matches</p>
        ) : (
          filtered.map((s) => (
            <PickerItem
              key={s.id}
              server={s}
              selected={s.id === selectedId}
              onSelect={onSelect}
            />
          ))
        )}
      </div>
    </aside>
  );
}

function PickerItem({
  server,
  selected,
  onSelect,
}: {
  server: ServerSnapshot;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      className={`picker-item ${selected ? "picker-item--active" : ""}`}
      onClick={() => onSelect(server.id)}
      aria-current={selected ? "true" : undefined}
    >
      <StatusDot status="offline" showLabel={false} />
      <span className="picker-item__name">{server.name}</span>
      <span className="picker-item__host mono muted">{server.host}</span>
    </button>
  );
}

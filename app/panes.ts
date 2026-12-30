export type Panes = { active: string; partner: string; right: boolean };
export function selectPane(p: Panes, id: string): Panes {
  return id === p.partner && id
    ? { active: id, partner: p.active, right: !p.right }
    : { ...p, active: id };
}
export function single(active: string): Panes {
  return { active, partner: "", right: false };
}
export function closePane(p: Panes, id: string, fallback: string) {
  if (id === p.active) return single(p.partner || fallback);
  return id === p.partner ? single(p.active) : p;
}

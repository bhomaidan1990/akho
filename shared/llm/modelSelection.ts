export function modelSelectionKey(model: {
  title?: string;
  model: string;
  origin?: string;
  originName?: string;
}): string {
  // Clean display names collide between local and SSH copies of the
  // same model; persist origin identity, never the display title,
  // for SSH models. The forwarded port changes, the host does not.
  return model.origin === "ssh"
    ? `ssh:${model.originName ?? ""}:${model.model}`
    : (model.title ?? model.model);
}

// The hub refuses with "permission denied: only owners of this hub can do
// this". The CLI adds who it is signed in as and who the owners are, so the
// refusal says where to go next.

export function isRefusal(message: string): boolean {
  return /permission denied/.test(message);
}

// Lines to print under the refusal. `me` is the signed-in person or agent
// (null when the identity has no name here).
export function permissionHelp(me: string | null, server: string, owners: string[]): string[] {
  const lines = [me ? `you are signed in as ${me} on ${server}` : `you are not signed in on ${server} (hub auth login)`];
  if (owners.length) {
    lines.push(`owners of this hub: ${owners.join(', ')}`);
    lines.push(`ask ${owners.length === 1 ? 'them' : 'one of them'} to do it, or run it signed in as an owner`);
  }
  return lines;
}

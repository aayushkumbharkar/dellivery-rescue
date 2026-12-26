/** The link token belongs in the fragment. A /c/<token> address is moved there without any API call. */
export function readChatLocation(pathname: string, hash: string): { token: string; redirect: string | null } {
  const fromPath = pathname.replace(/^\/c\/?/, "");
  const token = hash.slice(1) || fromPath;
  return { token, redirect: fromPath ? `/c#${token}` : null };
}

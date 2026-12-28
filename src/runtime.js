// Which runtime the client is running on, for what differs from Node. A mutable object so
// the tests can try each runtime's way under Node.
export const runtime = {
  // Bun swaps the undici package for a stand-in built on its own fetch. Its dispatchers do
  // nothing, and its FormData only sends the bytes a File was made with.
  isBun: Boolean(process.versions.bun),
  // Deno runs the real undici on its node:net, where undici never notices a connection that
  // closes partway through a response, and waits for the rest forever. Deno's own fetch does.
  isDeno: Boolean(process.versions.deno),
}

// Loaded into Gondolin's image builder, which runs without a network after the installer downloaded and verified every
// file it needs. For x86_64 it first asks for a kernel archive that was never published, and uses the verified one only
// after a 404. Without a network that request fails in another way, and the build would stop there.
globalThis.fetch = async () => new Response(null, { status: 404 });

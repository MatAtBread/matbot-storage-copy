import { MapBackend } from '../fakes.ts';

// A storage plugin whose backend is one the test holds, so a restore can be set up and read back.
export const held: { backend: MapBackend } = { backend: new MapBackend() };
export const plugin = { storageBackend: { openAt: async () => held.backend } };

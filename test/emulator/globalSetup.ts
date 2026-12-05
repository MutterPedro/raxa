import { execFileSync } from 'node:child_process';

import { GenericContainer, type StartedContainer, Wait } from 'testcontainers';

/**
 * Boots the Firebase emulator suite (auth + Firestore, image built from
 * `test/emulator/Dockerfile`) via Testcontainers over the user's podman socket
 * and keeps it alive for the whole suite. Fixed host ports (16080/16099): the
 * dev server env (`VITE_FIRESTORE_EMULATOR_HOST` & friends in
 * `playwright.emulator.config.ts`) has to name them before any browser loads,
 * so dynamic ports would need an extra wiring hop for no benefit here.
 * 8080/9099 are skipped because llama-swap already owns 8080 on this box.
 */
const IMAGE = 'localhost/raxa-firebase-emulator:latest';
const FIRESTORE_HOST_PORT = 16080;
const AUTH_HOST_PORT = 16099;

/** Where the running emulator answers on the host (tests hit these directly). */
export const EMULATOR = {
  firestore: `http://127.0.0.1:${FIRESTORE_HOST_PORT}`,
  auth: `http://127.0.0.1:${AUTH_HOST_PORT}`,
};

/** Marks containers we own, so an interrupted run's leftovers can be reaped. */
const OWN_LABEL = 'raxa-emulator=true';

export default async function globalSetup(): Promise<() => Promise<void>> {
  // Testcontainers speaks the Docker API; podman exposes it on the user socket.
  // Ryuk (the reaper container) is unreliable on rootless podman — teardown is
  // this function's job instead.
  process.env.DOCKER_HOST ??= `unix://${process.env.XDG_RUNTIME_DIR}/podman/podman.sock`;
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';

  // A run killed before its teardown leaves its container (and its fixed
  // host-port binding) behind, so the next start would fail with "address
  // already in use". Reap leftovers by label before starting a fresh one.
  const strays = execFileSync('podman', ['ps', '-a', '--filter', `label=${OWN_LABEL}`, '--format', '{{.ID}}'], {
    encoding: 'utf8',
  }).trim();
  if (strays) execFileSync('podman', ['rm', '-f', ...strays.split(/\s+/)], { stdio: 'ignore' });

  let container: StartedContainer;
  try {
    container = await new GenericContainer(IMAGE)
      .withLabels({ 'raxa-emulator': 'true' })
      .withExposedPorts({ container: 8080, host: FIRESTORE_HOST_PORT })
      .withExposedPorts({ container: 9099, host: AUTH_HOST_PORT })
      .withWaitStrategy(Wait.forLogMessage(/All emulators ready/))
      .start();
  } catch (error) {
    throw new Error(
      `Could not start ${IMAGE}. Build it first with: podman build -t raxa-firebase-emulator test/emulator`,
      {
        cause: error,
      },
    );
  }

  return async () => {
    await container.stop();
  };
}

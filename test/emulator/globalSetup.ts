import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { GenericContainer, type StartedContainer, Wait } from 'testcontainers';

/**
 * Boots the Firebase emulator suite (auth + Firestore, image built from
 * `test/emulator/Dockerfile` on first use) via Testcontainers and keeps it
 * alive for the whole Playwright run. Works on both container runtimes:
 * Testcontainers speaks the Docker API, so it uses the podman user socket
 * when one is up (this box has podman, no Docker) and otherwise falls
 * through to the runner's Docker Engine (GitHub-hosted runners).
 * Fixed host ports (16080/16099): the dev server env in `playwright.config.ts`
 * has to name them before any browser loads, so dynamic ports would need an
 * extra wiring hop for no benefit here. 8080/9099 are skipped because
 * llama-swap already owns 8080 on this box.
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

/**
 * CLI of the runtime Testcontainers will talk to: podman when its user socket
 * exists (and nothing pinned DOCKER_HOST), Docker otherwise. Matches the
 * runtime detection below.
 */
const CONTAINER_CLI = (() => {
  const podmanSocket = process.env.XDG_RUNTIME_DIR ? `${process.env.XDG_RUNTIME_DIR}/podman/podman.sock` : undefined;
  if (!process.env.DOCKER_HOST && podmanSocket && existsSync(podmanSocket)) {
    process.env.DOCKER_HOST = `unix://${podmanSocket}`;
    return 'podman';
  }
  return 'docker';
})();

export default async function globalSetup(): Promise<() => Promise<void>> {
  // Ryuk (Testcontainers' reaper container) is unreliable on rootless podman;
  // this setup's own teardown handles cleanup instead.
  process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';

  // A run killed before its teardown leaves its container (and its fixed
  // host-port binding) behind, so the next start would fail with "address
  // already in use". Reap leftovers by label before starting a fresh one.
  const strays = execFileSync(CONTAINER_CLI, ['ps', '-aq', '--filter', `label=${OWN_LABEL}`], {
    encoding: 'utf8',
  }).trim();
  if (strays) execFileSync(CONTAINER_CLI, ['rm', '-f', ...strays.split(/\s+/)], { stdio: 'ignore' });

  // Build the emulator image on demand (fresh checkout, CI, after Dockerfile
  // edits): keeps `npm run test:integration` self-contained.
  try {
    execFileSync(CONTAINER_CLI, ['image', 'inspect', IMAGE], { stdio: 'ignore' });
  } catch {
    execFileSync(CONTAINER_CLI, ['build', '-t', IMAGE, 'test/emulator'], { stdio: 'inherit' });
  }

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
      `Could not start ${IMAGE} on ${CONTAINER_CLI}. Build it manually for the error: ${CONTAINER_CLI} build -t ${IMAGE} test/emulator`,
      {
        cause: error,
      },
    );
  }

  return async () => {
    await container.stop();
  };
}

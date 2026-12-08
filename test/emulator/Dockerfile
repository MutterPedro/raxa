# Firebase emulator suite (auth + firestore) for the sync convergence suites.
# The official Firestore emulator is a Java jar (firebase-tools v15 needs JRE 21),
# so the JRE lives in here and nowhere on the host. test/emulator/globalSetup.ts
# builds and runs it, tagged by the hash of the files copied in below, so an
# edit to the rules or indexes takes effect on the next run:
#   podman build -t raxa-firebase-emulator test/emulator
# trixie (not bookworm) because firebase-tools v15 requires JRE 21 and Debian 12 only ships 17.
FROM docker.io/library/node:22-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openjdk-21-jre-headless \
  && rm -rf /var/lib/apt/lists/*

# Pinned: bump deliberately together with the emulator expectations in the suites.
RUN npm install -g firebase-tools@15.38.1

WORKDIR /emulator
COPY firebase.json firestore.rules firestore.indexes.json ./

EXPOSE 8080 9099

# demo-raxa: the emulator needs a project, but never a real one or credentials.
CMD ["firebase", "emulators:start", "--only", "auth,firestore", "--project", "demo-raxa"]

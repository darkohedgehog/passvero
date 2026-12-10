// Pass the upstream engine version of the upgrade candidate (without a distro revision).
import { supportedEngineVersion } from "../src/infrastructure/documents/freshclam-evidence";

const [candidate] = process.argv.slice(2);
if (process.argv.length !== 3 || !candidate || !/^\d+\.\d+\.\d+$/.test(candidate)) {
  console.error("Usage: check-clamav-engine <upstream-engine-version>");
  process.exitCode = 2;
} else {
  const supported = supportedEngineVersion(candidate);
  console.log(JSON.stringify({ candidate, supported }));
  process.exitCode = supported ? 0 : 1;
}

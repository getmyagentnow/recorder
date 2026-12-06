# Third-Party Notices

`@gman-ai/recorder` is distributed as a single self-contained JavaScript artifact. The following third-party
packages are bundled into `dist/gman.js` at build time (only Node built-ins remain external; the published
package declares zero runtime dependencies). The authoritative, build-generated list is `dist/BUNDLED-PACKAGES.txt`.

| Package | License |
|---|---|
| jsonc-parser | MIT |
| postgres | Unlicense |
| zod | MIT |

Internal GMAN sources bundled into the artifact: `@gman-ai/hooks`, `@gman-ai/activity-core` (not published
separately; these names are not required by the user at install or runtime).

The **full upstream license/copyright texts** for every bundled package are generated at build time and shipped in
**`dist/THIRD-PARTY-LICENSES.txt`**, with a machine-readable **`dist/THIRD-PARTY-INVENTORY.json`** (name, resolved
version, detected license, whether a license-text file was found). Both are inside the `files` allowlist (under
`dist`). The build **fails** if any bundled package lacks resolvable version/license data. Where an upstream package ships
no standalone license file, that is recorded explicitly with its SPDX license rather than fabricated (of the three
packages currently bundled, `postgres` ships no license file; its entry records the SPDX id `Unlicense`).
`dist/BUNDLED-PACKAGES.txt` is the authoritative bundled-package list.

# 3D scene client

Open a saved scene, explore the bundled example, or reconstruct a scene with the [server](https://github.com/SaidAyad73/3D-World-Server). Use a desktop browser with WebGL 2 and pointer lock.

## Run

Use Node.js compatible with Vite 8 and run `npm ci` then `npm run dev`. Open the URL Vite prints. No server is needed for the sample. Click the scene and press E to grab the orange parcel. Click to throw it or press E again to drop it. WASD walks, Shift runs, Space jumps and Escape releases the pointer.

The sample is an open platform. Walking off the edge returns the avatar to its starting point. Reload the scene to recover lost objects.

The viewer keeps reconstructed dimensions intact. It estimates avatar scale from the generated ground slab, whose thickness represents 0.07 movement units. Earlier archives keep their original wall-based scale. Neither convention establishes real-world distance.

**Save ZIP** downloads the original scene with its manifest, physics, transforms and self-contained GLBs. Open it with **Open local scene** after restarting the app. The archive stores the reconstructed layout. It excludes gameplay progress, source photos and credentials. Use trusted archives.

## Reconstruct

1. Open Connection and supply the reachable server origin, a session token and the per-request timeout in seconds. Use HTTPS for remote servers. Credentials stay in the current tab. Configure the matching browser origin on the server.
2. Choose one photo, overlapping views of one scene, or one recorded video. Start reconstruction. A connection failure stops the request.
3. Review each suggested object with **Edit**. Check its mask on the original image. Uncheck unwanted objects, give objects meaningful names for the physics estimator, or choose another view and drag a box around a missing object. Include or exclude areas by clicking.
4. Build the selected objects. Save the result before ending the server session.

## Contract and tests

[openapi.yaml](openapi.yaml) defines the REST contract. Run `npm run contract` after edits, then `npm run build`. Commit the generated types with the specification. Update the pinned revision in the server workflow after both sides agree on changes.

For a browser test, start Vite, set `CLIENT_URL` to its printed address and run `node tests/replay.mjs`. Set `BROWSER_CHANNEL` to an installed Playwright channel or install Chromium with `npx playwright install chromium`.

See [code_structure.md](code_structure.md) for module responsibilities.
## Physics components and archive compatibility

The client checks the API version and capability map before upload. Version 2 scenes group estimates by component ID in each object's physics record. An empty record is valid. Known values are validated against the client contract, including zero friction and restitution. The client preserves unfamiliar components and fields on save and reports them when loading. Version 1 ZIPs migrate in memory and save in version 2 format.

Every object receives a box collider from the reconstructed dimensions. Unknown body types and dynamic bodies without usable mass remain collision-only. To enable gravity, pickup and throwing, supply a dynamic body with positive mass in kilograms. A second option is positive density and a reliable enclosed volume in cubic meters on a calibrated scene with units `m`. Relative dimensions never establish physical volume. Rapier requires numeric contact coefficients. Missing values contribute zero to the engine's contact calculation without changing the archived estimates. The other collider can still contribute to the combined response.

To extend physics, add the component schema under `components.schemas.Physics.properties` in the client contract and describe estimation instructions there. Register the handler in `src/physics.ts`, regenerate the types and update the server's contract pin. Add engine support for new behaviors where needed. General request and archive handling stay unchanged.

Run `node tests/physics.mjs` against the Vite development server with the same environment as the replay test. It covers missing estimates, mass derivation, zero coefficients, invalid values, a custom handler, legacy loading and preservation of unknown components.

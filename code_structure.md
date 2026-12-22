# Client structure

- `index.html` and `src/style.css` define the capture, review and game interface.
- `openapi.yaml` owns request and response schemas. `src/contract.ts` is generated. `src/types.ts` exports the shared types.
- `src/main.ts` connects the UI, mask editor and game lifecycle. `src/api.ts` handles authentication, polling, errors and artifacts.
- `src/storage.ts` checks transforms, physics and binary headers, then saves or loads scene archives. `src/demo.ts` builds an open practice platform.
- `src/physics.ts` validates component data from the shared schema, interprets supported behaviors and upgrades legacy estimates.
- `src/world.ts` maps scene data to Three.js and Rapier, handles input, collisions, picking, throwing and recovery from falls. `src/avatar.ts` animates the landmark-compatible rig.
- `tests/physics.mjs` covers optional estimates, a custom handler and ZIP compatibility.
- `tests/replay.mjs` exercises pointer lock, pickup, throwing, offline replay and rejection of an incomplete archive.
- `package.json`, `package-lock.json` and `tsconfig.json` define build commands, dependencies and compiler settings.

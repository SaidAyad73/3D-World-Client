# Client structure

- `index.html` and `src/style.css` define the capture, review and game interface.
- `openapi.yaml` owns request and response schemas. `src/contract.ts` is generated. `src/types.ts` exports the shared types.
- `src/main.ts` connects the UI, mask editor and game lifecycle. `src/api.ts` handles authentication, polling, errors and artifacts.
- `src/storage.ts` validates, saves and loads scene archives. `src/demo.ts` builds a synthetic playable example.
- `src/world.ts` maps scene data to Three.js and Rapier, handles input, collisions, picking and throwing. `src/avatar.ts` animates the landmark-compatible rig.
- `tests/replay.mjs` exercises pointer lock, pickup, throwing and local replay.
- `package.json`, `package-lock.json` and `tsconfig.json` define build commands, dependencies and compiler settings.

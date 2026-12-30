# Hoppscotch in MilierX

Source [hoppscotch/hoppscotch at f690151d](https://github.com/hoppscotch/hoppscotch/tree/f690151d3f262c97305f87ddf141c6c39699b21e)

Revision `f690151d3f262c97305f87ddf141c6c39699b21e`

[MIT license](./LICENSE) · Copyright (c) 2022

All local paths below are relative to `apps/desktop/src/lib/apiWorkbench/`.

| Local module | Upstream source under `packages/` |
| --- | --- |
| `hoppscotch/headers.ts` | `hoppscotch-common/src/helpers/headers.ts` |
| `hoppscotch/findStatusGroup.ts` | `hoppscotch-common/src/helpers/findStatusGroup.ts` |
| `hoppscotch/predefinedVariables.ts` | `hoppscotch-data/src/predefinedVariables.ts` |
| `request.ts` | Adapted from `hoppscotch-data/src/environment/index.ts` and `hoppscotch-common/src/helpers/utils/EffectiveURL.ts` |
| `realtime.ts` | Adapted from `hoppscotch-common/src/helpers/realtime/WSConnection.ts` and `SSEConnection.ts` |
| `collections.ts` | Adapted from `hoppscotch-data/src/{collection,rest,graphql}/index.ts`, the corresponding versioned schemas, `hoppscotch-data/src/rawKeyValue.ts` and `hoppscotch-common/src/helpers/import-export/export/{myCollections,gqlCollections}.ts` |

The adapters use MilierX request and environment state. Collection export uses the Hoppscotch v12 collection, REST v"17" and GraphQL v10 formats. Import flattens nested folders, resolves inherited headers and auth settings, and assigns new local IDs. The converter retains the Hoppscotch raw key-value syntax for URL-encoded forms.

Scripts are never evaluated or saved. Collection variables, saved responses, unsupported auth schemes and file bodies are omitted with warnings. A collection export is a portable request list and does not include empty folders or execution history.

Environment file import and export in `environments.ts` adapt `packages/hoppscotch-data/src/environment/v/{0,1,2}.ts` and `packages/hoppscotch-common/src/helpers/{clientLocalVariables,import-export/export/environments}.ts`. MilierX imports shared defaults and generates fresh local identifiers. Secret and client-local values are omitted. The embedded license is available in the API workspace sidebar.

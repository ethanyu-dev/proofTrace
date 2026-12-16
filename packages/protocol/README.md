# @prooftrace/protocol

Public TypeScript types, Zod validation schemas, URL/PII sanitization utilities, clock skew calibration, and route-to-module analytics helpers for [ProofTrace](https://github.com/ethanyu-dev/proofTrace).

## Installation

```bash
pnpm add @prooftrace/protocol
# or
npm install @prooftrace/protocol
```

## Exports

- **Telemetry & Analytics Contracts**: `BatchEnvelope`, `RawTelemetryEvent`, `NormalizedEvent`, `ModuleResolution`, `UserActivitySummary`, `ModuleUsageReport`, `CohortCompareResult`, `SessionNarrativeResult`, `ProjectConfig`, `ProjectSemanticCatalog`
- **Validation Schemas**: `BatchEnvelopeSchema`, `ReplayChunkHeadersSchema`, `ProjectSemanticCatalogInputSchema`
- **Privacy & URL Helpers**: `sanitizeUrl`, `sanitizeProperties`, `extractDomain`, `truncateString`, `maskIpAddress`
- **Dwell & Module Helpers**: `mergeActiveIntervals`, `computePercentile`, `deriveDefaultModuleFromPath`, `calibrateEventTimestamp`

## License

MIT

# @prooftrace/protocol

Public TypeScript types, Zod validation schemas, URL/PII sanitization utilities, clock skew calibration, and route-to-module analytics helpers for [ProofTrace](https://github.com/ethanyu-dev/proofTrace).

## Installation

```bash
pnpm add @prooftrace/protocol
# or
npm install @prooftrace/protocol
```

## Exports

- **Telemetry & Analytics Contracts**: `BatchEnvelope`, `RawTelemetryEvent`, `NormalizedEvent`, `ModuleResolution`, `UserActivitySummary`, `ModuleUsageReport`, `CohortCompareResult`, `SessionNarrativeResult`, `ProjectConfig`, `RemoteSdkConfig`, `ProjectSemanticCatalog`, `FunnelRequest`, `FunnelResult`, `FunnelStepSessionsRequest`
- **Stability, SourceMaps, Alerts & RUM Contracts**: `ErrorIssueRecord`, `ErrorIssueSummary`, `ErrorIssueDetail`, `ErrorStackFrame`, `ApiHealthSummary`, `ApiHealthDetailResult`, `ReleaseSourceMapRecord`, `ProjectAlertRuleRecord`, `ProjectAlertEventRecord`, `WebVitalsSummaryResult`, `RoutePerfSummaryResult`, `FrustrationSummaryResult`
- **Cybersecurity Telemetry & Risk Control Contracts (v0.5.0)**: `SecurityEventName`, `SecurityCategory`, `SecuritySeverity`, `SecurityTrustTier`, `SecurityDirective`, `ProjectSecurityConfig`, `SecurityRiskRuleRecord`, `SecurityIncidentRecord`, `SecurityPolicyListEntry`, `SecurityRiskEvaluateRequest`, `SecurityRiskEvaluateResponse`, `SecurityPostureReport`, `SecurityActorRiskProfile`, `BUILTIN_SECURITY_RULE_TEMPLATES`, `decideRiskAction`, `computeSecurityFingerprint`, `sanitizeUntrustedTelemetryText`, `buildCspSuggestion`
- **Validation Schemas & Guardrails**: `BatchEnvelopeSchema`, `ReplayChunkHeadersSchema`, `ProjectSemanticCatalogInputSchema`, `ErrorIssueStatusSchema`, `ProjectAlertRuleTypeSchema`, `WebVitalMetricNameSchema`, `ProjectSecurityConfigInputSchema`, `SecurityRiskRuleInputSchema`, `SecurityPolicyListInputSchema`, `SecurityRiskEvaluateRequestSchema`, `isValidWebhookUrl`, `isValidTraceUrlTemplate`
- **Privacy & URL Helpers**: `sanitizeUrl`, `sanitizeProperties`, `extractDomain`, `truncateString`, `maskIpAddress`
- **Dwell, Clock, Routing & Vitals Helpers**: `mergeActiveIntervals`, `computePercentile`, `stripRouterBasename`, `deriveDefaultModuleFromPath`, `normalizeApiRoute`, `calibrateEventTimestamp`, `computeReplaySeekOffsetMs`, `WEB_VITAL_THRESHOLDS`, `rateWebVital`

For full protocol and architecture details, see the [ProofTrace Design Docs](https://github.com/ethanyu-dev/proofTrace/tree/main/docs).

## License

MIT

export function simpleEvidenceRecord(label: string, details: string): Record<string, string> {
  return { [label]: details }
}

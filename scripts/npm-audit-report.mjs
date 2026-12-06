import { readFileSync, writeFileSync } from "node:fs";

const [auditFile, exitStatus, showDemo] = process.argv.slice(2);
const audit = JSON.parse(readFileSync(auditFile, "utf8"));

if (audit.auditReportVersion !== 2 || audit.error || !audit.vulnerabilities) {
  throw new Error(`npm audit did not return a valid report (exit ${exitStatus}): ${audit.error?.summary ?? "missing findings data"}`);
}

const vulnerabilities = Object.values(audit.vulnerabilities);
if (exitStatus !== "0" && (exitStatus !== "1" || vulnerabilities.length === 0)) {
  throw new Error(`npm audit failed with exit ${exitStatus}`);
}

function result(ruleId, level, text, uri) {
  return {
    ruleId,
    level,
    message: { text },
    locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
  };
}

const results = vulnerabilities.map(({ name, severity, range, via }) => {
  const details = via.map((item) => typeof item === "string" ? item : `${item.title} (${item.url})`);
  const level = ["critical", "high"].includes(severity) ? "error" : "warning";
  return result(`npm-audit/${name}`, level,
    `${name} (${range}): ${severity}. ${details.join("; ")}`, "package-lock.json");
});

if (showDemo === "true") {
  results.push(result("npm-audit/demo-advisory", "error",
    "DEMO ONLY — simulated dependency advisory. No vulnerable package was added.",
    "scripts/npm-audit-report.mjs"));
}

writeFileSync("npm-audit.sarif", JSON.stringify({
  version: "2.1.0",
  $schema: "https://json.schemastore.org/sarif-2.1.0.json",
  runs: [{ tool: { driver: { name: "npm audit" } }, results }],
}, null, 2) + "\n");
console.log(`npm audit: ${vulnerabilities.length} real package findings; ${showDemo === "true" ? 1 : 0} simulated finding.`);

import { readFileSync, writeFileSync } from "node:fs";

const directory = "container-security";
const images = readFileSync(`${directory}/images.txt`, "utf8").trim().split("\n");
const readReport = (file) => JSON.parse(readFileSync(`${directory}/${file}`, "utf8"));

const runs = images.map((image) => {
  const [service, tag, id] = image.split(" ");
  const scan = readReport(`${service}.json`);
  const sarif = readReport(`${service}.sarif`);
  const sbom = readReport(`${service}.cdx.json`);
  if (scan.Metadata?.ImageID !== id || sarif.version !== "2.1.0" ||
      sarif.runs?.length !== 1 || sbom.bomFormat !== "CycloneDX") {
    throw new Error(`Invalid reports for ${service} (${id})`);
  }

  const [run] = sarif.runs;
  const findings = run.results ?? [];
  const summaryFile = `${service}-findings.txt`;
  const summary = [`Image: ${tag} (${id})`];
  for (const finding of findings) {
    const imagePaths = (finding.locations ?? [])
      .map((location) => location.physicalLocation?.artifactLocation?.uri)
      .filter(Boolean);
    summary.push(`[${finding.level ?? "warning"}] ${finding.ruleId} ${imagePaths.join(", ")} ${finding.message.text.replace(/\s+/g, " ")}`);
    finding.message.text = `[${service}] ${finding.message.text}`;
    finding.locations = [{
      physicalLocation: {
        artifactLocation: { uri: `${directory}/${summaryFile}` },
        region: { startLine: summary.length },
      },
    }];
  }
  writeFileSync(`${directory}/${summaryFile}`, summary.join("\n") + "\n");

  console.log(`${service}: ${findings.length} findings in ${tag} (${id})`);
  return run;
});

writeFileSync(`${directory}/jenkins.sarif`, JSON.stringify({ version: "2.1.0", runs }, null, 2));
console.log(`Published reports for ${runs.length} built images.`);

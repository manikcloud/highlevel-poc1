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
  for (const finding of findings) {
    finding.message.text = `[${service}] ${finding.message.text}`;
    for (const location of finding.locations ?? []) {
      const artifact = location.physicalLocation?.artifactLocation;
      if (artifact?.uri) {
        artifact.uri = `container-images/${service}/${artifact.uri.replace(/^\/+/, "")}`;
        delete artifact.uriBaseId;
      }
    }
  }

  console.log(`${service}: ${findings.length} findings in ${tag} (${id})`);
  return run;
});

writeFileSync(`${directory}/jenkins.sarif`, JSON.stringify({ version: "2.1.0", runs }, null, 2));
console.log(`Published reports for ${runs.length} built images.`);

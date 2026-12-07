# Jenkins pipeline design

The pipeline validates a Git revision, builds nine service images, scans the exact images it built, and runs application checks against the local demo environment. Jenkins keeps the stage results and scan reports on the build page.

## How a change travels through Jenkins

```mermaid
flowchart TD
    Checkout["Check out the Git revision"] --> Environment["Check the local application and demo UI"]
    Environment --> Code["Check for secrets, install dependencies, and run types and tests"]
    Code --> Source["Scan source code and npm dependencies"]
    Source --> Build["Build nine service images and record their IDs"]
    Build --> Scan["Scan those image IDs and archive reports and SBOMs"]
    Scan --> Runtime["Run smoke and tenant-isolation tests against the running app"]
    Runtime --> Zap["Run the OWASP ZAP baseline against the demo UI"]
    Zap --> Reports["Review the Jenkins build and its evidence"]
```

A Git push is picked up by Jenkins SCM polling, or you can start the job manually. The Jenkins container runs the pipeline tools from [its Dockerfile](Dockerfile) and uses the local Docker daemon to build and scan images. The [Jenkinsfile](Jenkinsfile) defines the stage order.

## Stage-by-stage design

| Stage | What it does and why | Where to see the result |
| --- | --- | --- |
| **Checkout SCM** | Loads the selected Git revision. The commit identifies the source used by the build. | **Changes** or **Console Output** |
| **Check Main Environment** | Ensures PostgreSQL, Redis, and NATS are running. Checks app ports `3000–3008` and UI port `8090` through `host.docker.internal`. The app and UI must already be running. | **Console Output** shows the endpoint that failed if a service is down. |
| **Secret Scan — Gitleaks** | Scans Git history reachable from the checked-out revision. A finding fails the stage. Jenkins logs the rule, file, and line with the matched value redacted. | **Console Output** |
| **Install Locked Dependencies — npm ci** | Installs workspace dependencies from `package-lock.json`. A manifest and lockfile mismatch stops the run. | **Console Output** |
| **Check Workspace Types — TypeScript** | Checks that the TypeScript code agrees with its declared types and interfaces. A type error stops the run. | **Console Output** |
| **Run Workspace Test Suites — Node.js** | Verifies behavior in each workspace. Node writes JUnit XML, and Jenkins publishes it whether the test stage passes or fails. | **Tests** shows individual cases and assertion details. |
| **Static Application Security Testing (SAST) — Semgrep** | Inspects JavaScript and TypeScript source for security patterns. It produces SARIF, a standard format for analysis results. | **Semgrep SAST Warnings** and the archived SARIF file |
| **Software Composition Analysis (SCA) — npm audit** | Checks npm dependency versions against known advisories. The build parameter `SHOW_SCA_DEMO_FINDING` can add one labeled synthetic finding to demonstrate reporting. Uncheck it to see audit results alone. | **npm Dependency Audit Warnings** and the raw audit JSON |
| **Build Service Container Images — Docker** | Builds all nine images, tags them with the commit, a hash of the Jenkins job name, and the build number, and records their Docker image IDs. | **Build Artifacts → container-security/images.txt** |
| **Scan Built Container Images — Trivy** | Inspects the recorded image IDs for vulnerable operating-system and application packages. It publishes each scan and a CycloneDX software bill of materials (SBOM), an inventory of packages in the image. | **Container Security – Trivy Warnings** and **Build Artifacts → container-security** |
| **Smoke Test** | Sends a sample lead and checks that CRM stores it, the workflow completes, and an SMS reaches the simulated inbox. | **Console Output** lists the journey checks. |
| **Tenant-Isolation Test** | Verifies a token can read its own location's data and gets HTTP `403` for another location's data. | **Console Output** shows the access checks. |
| **OWASP ZAP Baseline** | Crawls the running demo UI on port `8090` and passively checks its HTTP responses. | **OWASP ZAP Report** for the current build. Check **Console Output** for scan status. |

## Image tags

Jenkins assigns each image a tag in the form `poc1-<service>:<7-character-commit-sha>-<job-hash>-<build-number>`. The job hash keeps a branch job and the main job from sharing a tag when both build the same commit under the same build number. The full commit SHA is stored in the `org.opencontainers.image.revision` image label. Use `container-security/images.txt` to match the tag and local image ID to the scan.

Docker Compose defaults to `:local` for developer builds. To use a Jenkins build on the same Docker daemon, copy its tag suffix from the manifest into `POC1_IMAGE_TAG` and run Compose with `--no-build --pull never`. Only select services whose images are already available locally.

## What a green build means

- **Required checks** stop the pipeline on failure. These include the environment check, Gitleaks, dependency installation, type checks, unit tests, the image build, and smoke and tenant-isolation tests.
- **Semgrep, npm audit, and Trivy findings** are currently informational. Scan or report-processing errors fail their stages. Use the linked reports to review findings before defining a release policy.
- **ZAP is advisory.** Jenkins records its exit code in the console and publishes the HTML report from the current job workspace. Findings are advisory. A scanner execution error or a missing or empty report fails the stage.
- **The runtime checks use the app already running on ports `3000–3008` and the UI on `8090`.** The current job builds and scans candidate images but does not deploy those image IDs for the runtime checks. The image manifest proves what Trivy scanned. It does not prove what the smoke test or ZAP exercised.

## Run and verify locally

1. Start the app and demo UI using the [quick start](../README.md#quick-start).
2. From the repo root, run `docker compose up -d --build jenkins` and open [Jenkins](http://localhost:8080/). If the setup wizard asks for the initial password, read it locally with `docker exec poc1-jenkins cat /var/jenkins_home/secrets/initialAdminPassword`.
3. Create a **Pipeline** job named `poc1-pipeline`. Use **Pipeline script from SCM**, Git URL `https://github.com/manikcloud/highlevel-poc1.git`, branch `*/main`, and script path `jenkins/Jenkinsfile`.
4. Open [poc1-pipeline](http://localhost:8080/job/poc1-pipeline/), choose **Build with Parameters**, and click **Build**. Open **Pipeline Overview** to see where the run stopped or completed. Use **Tests** and the security report tabs for details.

## Delivery metrics

The Jenkins **DORA Metrics** tab summarizes Jenkins build history. Use it to observe run frequency and recovery after build failures. Actual deployment metrics require deployment and incident events. The current post-build callback sends a Jenkins status and commit, while the [deployment API](../services/dora-exporter/src/routes.ts) requires lowercase status and start and finish timestamps. The callback therefore needs to be wired to a verified deployment before its data can support deployment-level DORA reporting.

For live service health, logs, and request traces, see the [observability guide](../observability/README.md).

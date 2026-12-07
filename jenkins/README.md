# HighLevel Jenkins pipeline

Open the [local Jenkins job](http://localhost:8080/job/poc1-pipeline/) and select a build.

| What you want to see | Jenkins view |
| --- | --- |
| Stage order, status, and duration | Pipeline Overview |
| Individual workspace tests and failures | Tests |
| Secret scan rules and redacted findings | Console Output |
| Static application security findings | Semgrep SAST Warnings |
| Dependency audit findings | npm Dependency Audit Warnings |
| Image findings and software inventories | Container Security – Trivy and Build Artifacts |
| HTTP baseline report | OWASP ZAP Report |
| Jenkins build-based delivery trends | DORA Metrics |

The Jenkins job uses the app and demo UI as runtime prerequisites. See the [repo setup](../README.md#jenkins-setup) for the current Jenkins environment and the [observability guide](../observability/README.md) for the Docker metrics, logs, and traces workflow. To run a dependency audit without the demo finding, uncheck `SHOW_SCA_DEMO_FINDING` in **Build with Parameters**.

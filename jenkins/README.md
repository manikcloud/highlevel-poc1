# Jenkins pipeline

## Jenkins setup

From the repository root, run `docker compose up -d --build jenkins`, then open [local Jenkins](http://localhost:8080/). If the setup wizard asks for the initial password, read it locally with `docker exec poc1-jenkins cat /var/jenkins_home/secrets/initialAdminPassword`.

Create a Pipeline job named `poc1-pipeline` using **Pipeline script from SCM**. Choose Git, use `https://github.com/manikcloud/highlevel-poc1.git` as the repository URL, set the branch to `*/main`, and set the script path to `jenkins/Jenkinsfile`. Start the app and demo UI using the [quick start](../README.md#quick-start) before running the job.

## Where to find results

Open [poc1-pipeline](http://localhost:8080/job/poc1-pipeline/) and select a build.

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

See the [observability guide](../observability/README.md) for Docker metrics, logs, and traces. To run a dependency audit without the demo finding, uncheck `SHOW_SCA_DEMO_FINDING` in **Build with Parameters**.

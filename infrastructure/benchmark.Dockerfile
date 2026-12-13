FROM python:3.12.9-slim
WORKDIR /app
COPY pyproject.toml README.md LICENSE ./
COPY incident_bench ./incident_bench
COPY simulator/src ./simulator/src
RUN pip install --no-cache-dir '.[postgres]'
USER 10001:10001
ENTRYPOINT ["python", "-m", "incident_bench"]
CMD ["benchmark"]

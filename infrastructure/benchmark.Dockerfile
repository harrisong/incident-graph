FROM node:22.22.1-bookworm-slim AS browser-build
WORKDIR /source/browser
COPY browser/package.json browser/package-lock.json ./
RUN npm ci
COPY browser/ ./
RUN npm run build

FROM python:3.12.9-slim
WORKDIR /app
COPY pyproject.toml README.md LICENSE ./
COPY incident_bench ./incident_bench
COPY simulator/src ./simulator/src
COPY --from=browser-build /source/build/site/lab ./build/site/lab
RUN pip install --no-cache-dir '.[postgres]'
USER 10001:10001
ENTRYPOINT ["python", "-m", "incident_bench"]
CMD ["benchmark"]

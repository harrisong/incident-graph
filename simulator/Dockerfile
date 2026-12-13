FROM eclipse-temurin:21-jdk-jammy AS build
WORKDIR /src
COPY simulator/src/main/java/ ./
RUN mkdir /classes && javac --release 21 -d /classes dev/incidentgraph/*.java && \
    jar --create --file /simulator.jar --main-class dev.incidentgraph.Server -C /classes .

FROM eclipse-temurin:21-jre-jammy
RUN useradd --uid 10001 --create-home lab && mkdir /data && chown lab:lab /data
WORKDIR /app
COPY --from=build /simulator.jar ./simulator.jar
USER lab
ENV LAB_BIND=0.0.0.0 LAB_PORT=8081 LAB_DATA_DIR=/data
EXPOSE 8081
ENTRYPOINT ["java", "-jar", "/app/simulator.jar"]

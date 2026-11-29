ARG TEMURIN_JRE_IMAGE=eclipse-temurin:21-jre-alpine
FROM ${TEMURIN_JRE_IMAGE}
WORKDIR /app
COPY target/scala-3.5.2/scada-stream-processing.jar ./
ENTRYPOINT ["java", "-cp", "/app/scada-stream-processing.jar:/app/profile/*", "scada.processing.runtime.ProcessingApp"]
CMD ["/app/config/application.conf"]

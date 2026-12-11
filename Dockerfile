FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8000 \
    FERIA_DATA_DIR=/data

WORKDIR /app

# Directorio para montar el Volumen / Disco Persistente en la nube
RUN mkdir -p /data

COPY app.py ./
COPY backend ./backend
COPY static ./static

EXPOSE 8000

CMD ["python", "app.py"]

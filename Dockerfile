FROM python:3.12-alpine
WORKDIR /app
RUN pip install --no-cache-dir pyyaml==6.0.2
COPY server.py .
# Page « Kaoto + sélecteur de worker », construite depuis le monorepo KaotoIO/kaoto
# (packages/ui/nyx-host.html + src/webview/nyx-start.tsx, `vite build --config nyx-host.vite.config.mjs`).
COPY web /web
ENV WEB_DIR=/web
# Pas de port publie : nginx l'atteint par nom, et c'est nginx qui porte l'authentification.
EXPOSE 8099
CMD ["python", "server.py"]

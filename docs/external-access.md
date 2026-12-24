# Внешний доступ через VPS

Схема для отдельного порта:

```text
браузер
  → https://VPS_IP:18090  (nginx: TLS + Basic Auth)
  → 127.0.0.1:18091 на VPS (обратный SSH-туннель)
  → 127.0.0.1:8090 на NAS (FDtorrent)
```

FDtorrent, Transmission и файлы остаются на NAS. Внешний VPS только принимает
HTTPS и передаёт HTTP-запросы через туннель.

## VPS

На VPS нужен Docker Compose и nginx. Пример каталога
`/home/USER/fdtorrent-gateway`:

`compose.yaml`:

```yaml
name: fdtorrent-gateway

services:
  gateway:
    image: nginx:stable-alpine
    container_name: fdtorrent-gateway
    restart: always
    network_mode: host
    volumes:
      - ./gateway.conf:/etc/nginx/conf.d/default.conf:ro
      - ./htpasswd:/etc/nginx/.htpasswd:ro
      - /home/USER/maze-inc-preview/tls:/etc/nginx/tls:ro
```

`gateway.conf`:

```nginx
server {
    listen 18090 ssl;
    server_name _;

    ssl_certificate /etc/nginx/tls/cert.pem;
    ssl_certificate_key /etc/nginx/tls/key.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    auth_basic "FDtorrent";
    auth_basic_user_file /etc/nginx/.htpasswd;

    client_max_body_size 50m;
    add_header X-Robots-Tag "noindex, nofollow" always;

    location / {
        proxy_pass http://127.0.0.1:18091;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_read_timeout 60s;
        proxy_send_timeout 60s;
        proxy_buffering off;
    }
}
```

Файл `htpasswd` создаётся отдельно, например:

```sh
printf 'fdtorrent:%s\n' "$(openssl passwd -apr1 'СМЕНИТЕ_ПАРОЛЬ')" > htpasswd
chmod 644 htpasswd
sudo docker compose up -d
```

Пароль и хеш не коммитятся в репозиторий. Сертификат Maze самоподписанный:
браузер покажет предупреждение, как и для самого Maze. В этой установке
используется тот же сертификат для IP-адреса VPS.

## Туннель NAS → VPS

На NAS создаётся отдельный ключ и systemd-сервис. Ключ в `authorized_keys` на
VPS ограничен только remote-forward порта `127.0.0.1:18091`, без shell:

```text
restrict,port-forwarding,permitlisten="127.0.0.1:18091",command="/bin/false" ssh-ed25519 AAAA... fdtorrent-tunnel
```

Пример `fdtorrent-tunnel.service`:

```ini
[Unit]
Description=FDtorrent reverse SSH tunnel to VPS
After=network-online.target docker.service
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/usr/bin/ssh -N -T -i /etc/fdtorrent-tunnel/id_ed25519 \
  -o IdentitiesOnly=yes -o BatchMode=yes \
  -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile=/etc/fdtorrent-tunnel/known_hosts \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -o ExitOnForwardFailure=yes \
  -R 127.0.0.1:18091:127.0.0.1:8090 \
  USER@VPS_IP
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now fdtorrent-tunnel.service
```

После этого порт `18091` на VPS ведёт к FDtorrent на NAS. Внешний порт `18090`
должен быть открыт в firewall VPS. Порт FDtorrent `8090` и RPC Transmission
наружу не публикуются.

Проверка:

```sh
sudo docker logs --tail 50 fdtorrent-gateway
sudo systemctl status fdtorrent-tunnel
curl -k -u fdtorrent:ПАРОЛЬ https://VPS_IP:18090/api/state
```

Без авторизации API должен отвечать `401`.

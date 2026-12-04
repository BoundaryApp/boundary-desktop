// web-browser, bitwarden-broker and bitwarden-signin as stack v0.3.17's docker-compose.yml has
// them (lines 2279–2306, 2352–2385, 2450–2480 and 2706–2721), trimmed.
export const V0317_COMPOSE = `services:
  hermes:
    tmpfs:
      - /tmp
  web-browser:
    profiles: ["web-browser"]
    read_only: true
    tmpfs:
      - /tmp:size=512m
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
      # Docker's default profile plus the clone, unshare and chroot cases
      # Chromium's namespace sandbox needs with no capabilities.
      - seccomp=./compose/bitwarden-signin/seccomp.json
    environment:
      - WEB_BROWSER_LISTEN=0.0.0.0:9222
  bitwarden-broker:
    profiles: ["bitwarden"]
    container_name: \${CONTAINER_PREFIX:-}bitwarden-broker
    user: "\${HERMES_UID:-1000}:\${HERMES_GID:-1000}"
    read_only: true
    tmpfs:
      - /tmp
      # The Unix socket for manual unlocks. No uid= or gid=: Podman refuses
      # both on a service tmpfs (CR 0041).
      - /run/bitwarden-sync:mode=1777
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
  bitwarden-signin:
    profiles: ["bitwarden"]
    read_only: true
    # The per-session Chromium profile (HOME, TMPDIR, cache, crash files).
    tmpfs:
      - /tmp:size=512m
    mem_limit: 768m
    cap_drop: [ALL]
    # Docker's default profile plus the clone, unshare and chroot cases
    # Chromium's namespace sandbox needs (see the comment key in the file).
    security_opt:
      - no-new-privileges:true
      - seccomp=./compose/bitwarden-signin/seccomp.json
    environment:
      - BITWARDEN_SIGNIN_SOCKET=/run/bitwarden-signin/signin.sock
    volumes:
      - bitwarden_signin:/run/bitwarden-signin

volumes:
  web_browser_profile:
  # bitwarden-signin's socket folder, mounted by it and bitwarden-broker only.
  bitwarden_signin:
    driver_opts:
      type: tmpfs
      device: tmpfs
      o: "mode=1777,size=1m"
`;

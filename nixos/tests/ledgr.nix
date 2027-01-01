{ module, pkgs }:

pkgs.testers.runNixOSTest {
  name = "ledgr-service";

  nodes.machine = { pkgs, ... }: {
    imports = [ module ];

    services.ledgr = {
      enable = true;
      baseUrl = "http://ledgr.test:8080";
    };
    networking.hosts."127.0.0.1" = [ "ledgr.test" ];
    services.nginx = {
      enable = true;
      virtualHosts."ledgr.test" = {
        listen = [{ addr = "127.0.0.1"; port = 8080; }];
        locations."/" = {
          proxyPass = "http://127.0.0.1:4200";
          recommendedProxySettings = true;
        };
      };
    };
    environment.systemPackages = [ pkgs.curl pkgs.jq ];
  };

  testScript = ''
    machine.wait_for_unit("ledgr.service")
    machine.wait_until_succeeds("curl -fsS http://127.0.0.1:4200/api/health | jq -e '.db == \"connected\"'", timeout=60)
    machine.wait_for_unit("nginx.service")
    machine.succeed("curl -fsS http://ledgr.test:8080/icon-192.png > /dev/null")
    machine.succeed("css=$(curl -fsS http://ledgr.test:8080/signup | grep -oE '/_next/static/[^\\\"]+\\.css' | head -n1); test -n \"$css\" && curl -fsS http://ledgr.test:8080\"$css\" > /dev/null")

    owner = "runuser -u ledgr -- psql -h /run/postgresql -v ON_ERROR_STOP=1 -d ledgr -Atc"
    app = "runuser -u ledgr_app -- psql -h /run/postgresql -v ON_ERROR_STOP=1 -d ledgr -Atc"
    assert int(machine.succeed(owner + " 'SELECT count(*) FROM drizzle.__drizzle_migrations'")) > 0
    machine.succeed(app + " 'SELECT count(*) FROM transactions'")
    machine.fail(app + " 'ALTER TABLE transactions DISABLE ROW LEVEL SECURITY'")
    machine.fail("runuser -u ledgr_app -- psql -h /run/postgresql -U ledgr -d ledgr -c 'SELECT 1'")

    import json
    def auth_post(endpoint, data):
        return machine.succeed(
            "curl -fsS -c /tmp/ledgr-test-cookies -H 'Content-Type: application/json' "
            "-H 'Origin: http://ledgr.test:8080' "
            f"--data '{json.dumps(data)}' http://ledgr.test:8080/api/auth/{endpoint}"
        )

    credentials = {"email": "smoke@ledgr.test", "password": "test-password-123"}
    auth_post("sign-up/email", {**credentials, "name": "Smoke Test"})
    machine.succeed("stat -c '%a' /var/lib/ledgr/{encryption-key,auth-secret} | diff - <(printf '600\\n600\\n')")
    machine.succeed("sha256sum /var/lib/ledgr/{encryption-key,auth-secret} >/tmp/ledgr-test-checksums")
    machine.succeed("systemctl restart ledgr.service")
    machine.wait_until_succeeds("curl -fsS http://ledgr.test:8080/api/health", timeout=60)
    machine.succeed("sha256sum -c /tmp/ledgr-test-checksums")
    auth_post("sign-in/email", credentials)
    machine.succeed("curl -fsS -b /tmp/ledgr-test-cookies http://ledgr.test:8080/api/auth/get-session | jq -e '.user.email == \"smoke@ledgr.test\"'")

    machine.succeed("systemctl stop ledgr.service ledgr-migrate.service")
    machine.succeed("runuser -u postgres -- psql -v ON_ERROR_STOP=1 -c 'ALTER ROLE ledgr_app BYPASSRLS'")
    machine.fail("systemctl start ledgr.service")
    machine.fail("curl --max-time 2 -fsS http://127.0.0.1:4200/api/health")
    machine.succeed("runuser -u postgres -- psql -v ON_ERROR_STOP=1 -c 'ALTER ROLE ledgr_app NOBYPASSRLS'")
    machine.succeed("systemctl start ledgr.service")
    machine.wait_until_succeeds("curl -fsS http://127.0.0.1:4200/api/health", timeout=60)

    with subtest("restore into an empty database"):
        machine.succeed("systemctl stop ledgr.service ledgr-migrate.service")
        machine.succeed("runuser -u ledgr -- pg_dump -h /run/postgresql -Fc ledgr >/tmp/ledgr-test.dump")
        machine.succeed("runuser -u postgres -- psql -v ON_ERROR_STOP=1 -c 'ALTER DATABASE ledgr RENAME TO ledgr_original'")
        machine.succeed("runuser -u postgres -- createdb --owner=ledgr ledgr")
        machine.succeed("runuser -u ledgr -- pg_restore -h /run/postgresql -d ledgr --no-owner --no-acl --exit-on-error --single-transaction </tmp/ledgr-test.dump")
        machine.succeed("systemctl start ledgr.service")
        machine.wait_until_succeeds("curl -fsS http://127.0.0.1:4200/api/health", timeout=60)
        machine.succeed("sha256sum -c /tmp/ledgr-test-checksums")
        auth_post("sign-in/email", credentials)
  '';
}

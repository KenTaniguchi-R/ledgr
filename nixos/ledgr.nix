{ config, lib, pkgs, ... }:

let
  cfg = config.services.ledgr;
  pg = config.services.postgresql;
  socketDir = builtins.head (lib.splitString "," (pg.settings.unix_socket_directories or "/run/postgresql"));
  databaseUrl = user: "postgresql://${user}@localhost:${toString pg.settings.port}/ledgr?host=${socketDir}";
  appDatabaseUrl = databaseUrl "ledgr_app";
  start = pkgs.writeShellScript "start-ledgr" ''
    set -e
    unset DATABASE_URL
    export APP_DATABASE_URL=${lib.escapeShellArg appDatabaseUrl}
    export HOSTNAME=${lib.escapeShellArg cfg.listenAddress} PORT=${toString cfg.port}
    export BETTER_AUTH_URL=${lib.escapeShellArg cfg.baseUrl}
    export LEDGR_DATA_DIR="$STATE_DIRECTORY"
    source ${cfg.package}/share/ledgr/ensure-secrets.sh
    exec ${lib.getExe cfg.package}
  '';
in {
  options.services.ledgr = {
    enable = lib.mkEnableOption "Ledgr personal finance server";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Ledgr standalone server package.";
    };
    listenAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "HTTP listen address. Does not open the firewall.";
    };
    port = lib.mkOption {
      type = lib.types.port;
      default = 4200;
      description = "HTTP listen port.";
    };
    baseUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://localhost:${toString cfg.port}";
      defaultText = lib.literalExpression ''"http://localhost:''${toString config.services.ledgr.port}"'';
      description = "Canonical origin used for authentication, including the scheme and non-default port.";
    };
    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/run/secrets/ledgr.env";
      description = "Absolute path to a runtime EnvironmentFile. Keep its contents outside the Nix store.";
    };
  };

  config = lib.mkIf cfg.enable {
    services.postgresql = {
      enable = true;
      package = lib.mkOverride 900 pkgs.postgresql_18;
      ensureDatabases = [ "ledgr" ];
      ensureUsers = [ { name = "ledgr"; ensureDBOwnership = true; } { name = "ledgr_app"; } ];
    };

    users.groups = { ledgr = {}; ledgr_app = {}; };
    users.users = {
      ledgr = { isSystemUser = true; group = "ledgr"; };
      ledgr_app = { isSystemUser = true; group = "ledgr_app"; };
    };

    systemd.services.ledgr-migrate = {
      description = "Ledgr database migrations and privileges";
      after = [ "postgresql.target" ];
      requires = [ "postgresql.target" ];
      partOf = [ "ledgr.service" ];
      environment = {
        DATABASE_URL = databaseUrl "ledgr";
        APP_DATABASE_URL = appDatabaseUrl;
      };
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        User = "ledgr";
        Group = "ledgr";
        ExecStart = "${cfg.package}/bin/ledgr-migrate";
        NoNewPrivileges = true;
      };
    };

    systemd.services.ledgr = {
      description = "Ledgr personal finance server";
      wantedBy = [ "multi-user.target" ];
      requires = [ "ledgr-migrate.service" ];
      after = [ "ledgr-migrate.service" "network.target" ];
      path = [ pkgs.nodejs_24 pkgs.coreutils pkgs.gnugrep ];
      serviceConfig = {
        ExecStart = start;
        User = "ledgr_app";
        Group = "ledgr_app";
        StateDirectory = "ledgr";
        StateDirectoryMode = "0700";
        Restart = "on-failure";
        RestartSec = 3;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        NoNewPrivileges = true;
      } // lib.optionalAttrs (cfg.environmentFile != null) {
        EnvironmentFile = cfg.environmentFile;
      };
    };
  };
}

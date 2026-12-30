# Production uses the PostgreSQL cluster in Kubernetes (kubernetes-infrastructure
# 10-postgres). A preview gets its own empty server that goes away with its
# namespace, and never sees the production address or password.
locals {
  database_production = terraform.workspace == "production"
  database_url = (
    local.database_production
    ? lookup(var.secrets, "CLUSTER_DATABASE_URL", "")
    : "postgres://postgres@postgres:5432/postgres"
  )
  # The PostgreSQL container on the LAN, copied once.
  previous_database_url = local.database_production ? lookup(var.secrets, "DATABASE_URL", "") : ""
}

resource "kubernetes_deployment" "preview_database" {
  count = local.database_production ? 0 : 1

  metadata {
    name      = "postgres"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  spec {
    replicas = 1

    strategy {
      type = "Recreate"
    }

    selector {
      match_labels = {
        app = "postgres"
      }
    }

    template {
      metadata {
        labels = {
          app = "postgres"
        }
      }

      spec {
        automount_service_account_token = false

        container {
          name  = "postgres"
          image = "postgres:17-alpine"

          # Only reachable inside the cluster and only holds test data.
          env {
            name  = "POSTGRES_HOST_AUTH_METHOD"
            value = "trust"
          }

          port {
            container_port = 5432
          }

          volume_mount {
            name       = "data"
            mount_path = "/var/lib/postgresql/data"
          }

          # Over TCP: the server that initializes the data only has a socket.
          readiness_probe {
            exec {
              command = ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"]
            }
            period_seconds = 2
          }

          resources {
            requests = {
              cpu    = "50m"
              memory = "64Mi"
            }
            limits = {
              memory = "256Mi"
            }
          }
        }

        volume {
          name = "data"
          empty_dir {}
        }
      }
    }
  }
}

resource "kubernetes_service" "preview_database" {
  count = local.database_production ? 0 : 1

  metadata {
    name      = "postgres"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  spec {
    selector = {
      app = "postgres"
    }

    port {
      port = 5432
    }
  }
}

# The database before PostgreSQL, no longer used by the app. Removing this deletes
# the data.
resource "kubernetes_persistent_volume_claim" "sqlite_db" {
  count = local.database_production ? 1 : 0

  metadata {
    name      = "${var.application_name}-sqlite-db"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  spec {
    access_modes = ["ReadWriteOnce"]

    storage_class_name = "local-path"

    resources {
      requests = {
        storage = "100Mi"
      }
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

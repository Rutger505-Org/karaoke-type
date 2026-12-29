# Namespace
resource "kubernetes_namespace" "app" {
  metadata {
    name = "${var.application_name}-${terraform.workspace}"
  }
}

# ConfigMap
resource "kubernetes_config_map" "app" {
  depends_on = [kubernetes_namespace.app]

  metadata {
    name      = "${var.application_name}-config"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  data = var.config
}

# Secret
resource "kubernetes_secret" "app" {
  depends_on = [kubernetes_namespace.app]

  metadata {
    name      = "${var.application_name}-secret"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  data = merge(var.secrets, { DATABASE_URL = local.database_url })

  lifecycle {
    precondition {
      condition     = local.database_url != ""
      error_message = "Set DEPLOYMENT_DATABASE_URL as a secret of the GitHub environment production."
    }
  }
}

# Deployment
resource "kubernetes_deployment" "app" {
  depends_on = [
    kubernetes_namespace.app,
    kubernetes_config_map.app,
    kubernetes_secret.app,
    kubernetes_deployment.preview_database,
    kubernetes_service.preview_database,
    kubernetes_persistent_volume_claim.sqlite_db,
  ]

  metadata {
    name      = "${var.application_name}-deployment"
    namespace = kubernetes_namespace.app.metadata[0].name
  }
  
  timeouts {
    # Pulling the image alone can take about a minute.
    create = "5m"
    update = "5m"
    delete = "1m"
  }

  spec {
    replicas = var.replicas

    # The old version must be gone before its SQLite data is copied, or what it
    # writes after that is lost.
    strategy {
      type = "Recreate"
    }

    selector {
      match_labels = {
        app = "${var.application_name}-deployment"
      }
    }

    template {
      metadata {
        labels = {
          app = "${var.application_name}-deployment"
        }

        # Force a rolling restart of the pod when secrets or config change.
        # Updating only a Secret/ConfigMap value doesn't alter the pod spec, so
        # the Deployment won't roll out and the pod keeps running with the old
        # env. Hashing the values into a template annotation changes the pod
        # template whenever they do, which forces a restart.
        # (timestamp() can't be used here: it differs between plan and apply,
        # which makes the kubernetes provider error with an inconsistent plan.)
        annotations = {
          "deployment/secrets-hash" = sha1(jsonencode(var.secrets))
          "deployment/config-hash"  = sha1(jsonencode(var.config))
        }
      }

      spec {
        automount_service_account_token = false

        init_container {
          name = "${var.application_name}-migrate-db"
          image = var.image
          command = [
            "sh",
            "-c",
            "cd /app && bun db:migrate && bun scripts/import-sqlite.ts"
          ]

          env_from {
            secret_ref {
              name = kubernetes_secret.app.metadata[0].name
            }
          }

          dynamic "env" {
            for_each = kubernetes_persistent_volume_claim.sqlite_db

            content {
              name  = "SQLITE_IMPORT_PATH"
              value = "/sqlite/db.sqlite"
            }
          }

          dynamic "volume_mount" {
            for_each = kubernetes_persistent_volume_claim.sqlite_db

            content {
              name       = "sqlite-data"
              mount_path = "/sqlite"
              read_only  = true
            }
          }
        }
        
        
        container {
          name  = var.application_name
          image = var.image

          resources {
            limits = {
              cpu    = "1000m"    # 1 CPU core
              memory = "512Mi"   # 1GB memory
            }
            requests = {
              cpu    = "250m"     # 0.25 CPU core
              memory = "256Mi"    # 512MB memory
            }
          }

          port {
            container_port = var.application_port
          }

          # The rollout (and so the deploy) only succeeds once the app answers;
          # until then the previous pod keeps serving.
          readiness_probe {
            http_get {
              path = "/api/health"
              port = var.application_port
            }
            period_seconds    = 5
            timeout_seconds   = 3
            failure_threshold = 3
          }

          # Public URL for Better Auth: TLS ends at the ingress, so the origin
          # derived from the request is http:// and every auth POST fails with
          # "Invalid origin".
          env {
            name  = "BETTER_AUTH_URL"
            value = "https://${var.hostname}"
          }

          env_from {
            config_map_ref {
              name = kubernetes_config_map.app.metadata[0].name
            }
          }

          env_from {
            secret_ref {
              name = kubernetes_secret.app.metadata[0].name
            }
          }
        }

        dynamic "volume" {
          for_each = kubernetes_persistent_volume_claim.sqlite_db

          content {
            name = "sqlite-data"

            persistent_volume_claim {
              claim_name = volume.value.metadata[0].name
            }
          }
        }
      }
    }
  }
}

# Service
resource "kubernetes_service" "app" {
  depends_on = [kubernetes_namespace.app]

  metadata {
    name      = "${var.application_name}-service"
    namespace = kubernetes_namespace.app.metadata[0].name
  }

  spec {
    selector = {
      app =  kubernetes_deployment.app.metadata[0].name
    }

    port {
      port        = 80
      target_port = var.application_port
      protocol    = "TCP"
    }

    type = "ClusterIP"
  }
}

# Only production may be indexed (workspaces: production / pr-<N>)
locals {
  is_production = terraform.workspace == "production"
}

# Keep previews out of search results. A header instead of a robots.txt
# Disallow: Google must be able to crawl a page to see its noindex.
resource "kubernetes_manifest" "noindex" {
  count      = local.is_production ? 0 : 1
  depends_on = [kubernetes_namespace.app]

  manifest = {
    apiVersion = "traefik.io/v1alpha1"
    kind       = "Middleware"
    metadata = {
      name      = "noindex"
      namespace = kubernetes_namespace.app.metadata[0].name
    }
    spec = {
      headers = {
        customResponseHeaders = {
          "X-Robots-Tag" = "noindex, nofollow"
        }
      }
    }
  }
}

# Ingress
resource "kubernetes_ingress_v1" "app" {
  depends_on = [
    kubernetes_namespace.app,
    kubernetes_service.app,
    kubernetes_manifest.noindex,
  ]

  metadata {
    name      = "${var.application_name}-ingress"
    namespace = kubernetes_namespace.app.metadata[0].name
    annotations = local.is_production ? {} : {
      "traefik.ingress.kubernetes.io/router.middlewares" = "${kubernetes_namespace.app.metadata[0].name}-noindex@kubernetescrd"
    }
  }

  spec {
    ingress_class_name = "traefik"

    tls {
      hosts       = [var.hostname]
      secret_name = "${var.application_name}-tls"
    }

    rule {
      host = var.hostname

      http {
        path {
          path      = "/"
          path_type = "Prefix"

          backend {
            service {
              name = kubernetes_service.app.metadata[0].name
              port {
                number = 80
              }
            }
          }
        }
      }
    }
  }
}

# Certificate
resource "kubernetes_manifest" "app" {
  depends_on = [
    kubernetes_namespace.app,
    kubernetes_ingress_v1.app
  ]

  manifest = {
    apiVersion = "cert-manager.io/v1"
    kind       = "Certificate"
    metadata = {
      name      = "${var.application_name}-certificate"
      namespace = kubernetes_namespace.app.metadata[0].name
    }
    spec = {
      secretName   = "${var.application_name}-tls"
      duration     = "2160h" # 90d
      renewBefore  = "360h" # 15d
      dnsNames     = [var.hostname]
      issuerRef = {
        name = var.certificate_issuer
        kind = "ClusterIssuer"
      }
    }
  }
}

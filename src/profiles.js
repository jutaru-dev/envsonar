// @ts-check

/**
 * Variables that SDKs, frameworks and container images read on their own, without a line of your code
 * naming them. A key from this list in .env.example is never reported as unused once the matching
 * dependency (or compose image) is found.
 *
 * markers: `npm:<pkg>`, `py:<pkg>`, `composer:<pkg>`, `nuget:<pkg>`, `gem:<pkg>`, `maven:<artifactId>`, `go:<module>`, `cargo:<crate>`, `image:<name>` (or `image:<org>/<name>`), `dotnet`, `compose`;
 * a trailing `*` matches a prefix.
 *
 * @type {{ source: string, markers: string[], keys: string[] }[]}
 */
export const PROFILES = [
  { source: "Next.js", markers: ["npm:next"], keys: ["PORT", "HOSTNAME", "NEXT_TELEMETRY_DISABLED"] },
  { source: "Nuxt", markers: ["npm:nuxt"], keys: ["NUXT_*", "NITRO_*", "PORT", "HOST"] },
  { source: "Auth.js", markers: ["npm:next-auth", "npm:@auth/*"], keys: ["NEXTAUTH_*", "AUTH_*"] },
  { source: "Prisma", markers: ["npm:prisma", "npm:@prisma/client"], keys: ["PRISMA_*"] },
  {
    // clerk.com/docs/guides/development/clerk-environment-variables: keys and sign-in URLs, per framework prefix
    source: "Clerk",
    markers: ["npm:@clerk/*"],
    keys: ["CLERK_*", "NEXT_PUBLIC_CLERK_*", "PUBLIC_CLERK_*", "EXPO_PUBLIC_CLERK_*", "NUXT_PUBLIC_CLERK_*", "VITE_CLERK_*"],
  },
  {
    source: "OpenAI SDK",
    markers: ["npm:openai", "npm:@ai-sdk/openai", "py:openai", "py:langchain-openai", "composer:openai-php/*"],
    keys: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID"],
  },
  {
    source: "Anthropic SDK",
    markers: ["npm:@anthropic-ai/sdk", "npm:@ai-sdk/anthropic", "py:anthropic", "py:langchain-anthropic"],
    keys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"],
  },
  {
    source: "Google AI SDK",
    markers: ["npm:@ai-sdk/google", "npm:@google/genai", "py:google-genai"],
    keys: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
  {
    source: "AWS SDK",
    markers: ["npm:aws-sdk", "npm:@aws-sdk/*", "py:boto3", "py:botocore", "composer:aws/aws-sdk-php", "nuget:AWSSDK.*", "gem:aws-sdk-*"],
    keys: ["AWS_*"],
  },
  {
    source: "Google Cloud",
    markers: ["npm:firebase-admin", "npm:@google-cloud/*", "py:google-cloud-*", "py:firebase-admin", "nuget:Google.Cloud.*"],
    keys: ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "FIREBASE_CONFIG"],
  },
  { source: "Sentry", markers: ["npm:@sentry/*", "py:sentry-sdk", "composer:sentry/*", "nuget:Sentry*", "gem:sentry-*"], keys: ["SENTRY_*"] },
  {
    // guides.rubyonrails.org: secret_key_base, credentials, Action Mailbox ingresses, Puma and Bundler read these on their own
    source: "Rails",
    markers: ["gem:rails", "gem:railties"],
    keys: [
      "SECRET_KEY_BASE", "RAILS_*", "DATABASE_URL", "PORT", "PIDFILE", "WEB_CONCURRENCY", "BUNDLE_*",
      "MAILGUN_INGRESS_SIGNING_KEY", "MANDRILL_INGRESS_API_KEY", "POSTMARK_INGRESS_*",
    ],
  },
  {
    // relaxed binding: any Spring Boot property from the environment (SPRING_DATASOURCE_URL, SERVER_PORT, LOGGING_LEVEL_ROOT)
    source: "Spring Boot",
    markers: ["maven:spring-boot*"],
    keys: ["SPRING_*", "SERVER_*", "MANAGEMENT_*", "LOGGING_*", "DEBUG", "TRACE", "JAVA_OPTS", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS"],
  },
  { source: "Quarkus", markers: ["maven:quarkus*"], keys: ["QUARKUS_*", "JAVA_OPTS", "JAVA_OPTS_APPEND", "JAVA_TOOL_OPTIONS"] },
  { source: "Micronaut", markers: ["maven:micronaut-*"], keys: ["MICRONAUT_*", "DATASOURCES_*", "JAVA_OPTS", "JAVA_TOOL_OPTIONS"] },
  { source: "Sidekiq", markers: ["gem:sidekiq"], keys: ["REDIS_URL", "REDIS_PROVIDER", "SIDEKIQ_*"] },
  { source: "libvips", markers: ["gem:ruby-vips", "gem:image_processing", "py:pyvips", "npm:sharp"], keys: ["VIPS_*"] },
  {
    source: "libpq",
    markers: ["npm:pg", "npm:postgres", "py:psycopg", "py:psycopg2", "py:psycopg2-binary", "py:asyncpg"],
    keys: ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSSLMODE", "PGAPPNAME"],
  },
  { source: "Vercel Postgres", markers: ["npm:@vercel/postgres"], keys: ["POSTGRES_*"] },
  { source: "Vercel KV", markers: ["npm:@vercel/kv"], keys: ["KV_*"] },
  { source: "Vercel Blob", markers: ["npm:@vercel/blob"], keys: ["BLOB_READ_WRITE_TOKEN"] },
  { source: "Upstash Redis", markers: ["npm:@upstash/redis"], keys: ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"] },
  {
    source: "Upstash QStash",
    markers: ["npm:@upstash/qstash"],
    keys: ["QSTASH_TOKEN", "QSTASH_URL", "QSTASH_CURRENT_SIGNING_KEY", "QSTASH_NEXT_SIGNING_KEY", "QSTASH_DEV"],
  },
  { source: "Vercel AI Gateway", markers: ["npm:ai", "npm:@ai-sdk/gateway"], keys: ["AI_GATEWAY_API_KEY"] },
  { source: "dotenvx", markers: ["npm:@dotenvx/dotenvx"], keys: ["DOTENV_*"] },
  { source: "Django", markers: ["py:django"], keys: ["DJANGO_SETTINGS_MODULE"] },
  {
    source: "Laravel",
    markers: ["composer:laravel/framework"],
    keys: [
      "APP_*", "LOG_*", "DB_*", "SESSION_*", "BROADCAST_*", "FILESYSTEM_*", "QUEUE_*", "CACHE_*", "MEMCACHED_*",
      "REDIS_*", "MAIL_*", "PUSHER_*", "VITE_*", "BCRYPT_ROUNDS", "PHP_CLI_SERVER_WORKERS",
      // read by the framework's own config/*.php, which an app may not publish (Laravel 11+)
      "AUTH_GUARD", "AUTH_MODEL", "AUTH_PASSWORD_BROKER", "AUTH_PASSWORD_RESET_TOKEN_TABLE", "AUTH_PASSWORD_TIMEOUT",
      "HASH_DRIVER", "HASH_VERIFY", "BCRYPT_LIMIT", "ARGON_MEMORY", "ARGON_THREADS", "ARGON_TIME",
      "DYNAMODB_CACHE_TABLE", "DYNAMODB_ENDPOINT", "MYSQL_ATTR_SSL_CA", "PAPERTRAIL_URL", "PAPERTRAIL_PORT",
      "SQS_PREFIX", "SQS_QUEUE", "SQS_SUFFIX", "BEANSTALKD_QUEUE", "BEANSTALKD_QUEUE_HOST", "BEANSTALKD_QUEUE_RETRY_AFTER",
      "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION", "AWS_BUCKET", "AWS_URL", "AWS_ENDPOINT",
      "AWS_USE_PATH_STYLE_ENDPOINT", "POSTMARK_TOKEN", "POSTMARK_MESSAGE_STREAM_ID", "RESEND_KEY", "ABLY_KEY", "ASSET_URL",
      "CONCURRENCY_DRIVER", "FRONTEND_URL", "SLACK_BOT_USER_OAUTH_TOKEN", "SLACK_BOT_USER_DEFAULT_CHANNEL",
      // the app skeleton's config/services.php and database.php, 5.8 to 12.x
      "DATABASE_URL", "MAILGUN_DOMAIN", "MAILGUN_SECRET", "MAILGUN_ENDPOINT", "SPARKPOST_SECRET", "POSTMARK_API_KEY", "RESEND_API_KEY",
    ],
  },
  {
    source: "Laravel AI",
    markers: ["composer:laravel/ai"],
    keys: [
      "OPENAI_*", "ANTHROPIC_*", "GEMINI_*", "AZURE_OPENAI_*", "OLLAMA_*", "OPEN_RESPONSES_*", "LARAVEL_CLOUD_MODEL_GATEWAY_*",
      "COHERE_API_KEY", "DEEPSEEK_API_KEY", "ELEVENLABS_API_KEY", "GROQ_API_KEY", "JINA_API_KEY", "MISTRAL_API_KEY",
      "OPENROUTER_API_KEY", "TYPESAFE_API_KEY", "VOYAGEAI_API_KEY", "XAI_API_KEY", "AWS_BEDROCK_*", "AWS_BEARER_TOKEN_BEDROCK",
    ],
  },
  {
    source: "Laravel Cashier",
    markers: ["composer:laravel/cashier"],
    keys: ["CASHIER_*", "STRIPE_KEY", "STRIPE_SECRET", "STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_TOLERANCE"],
  },
  {
    source: "MailerSend for Laravel",
    markers: ["composer:mailersend/laravel-driver"],
    keys: ["MAILERSEND_API_KEY", "MAILERSEND_API_HOST", "MAILERSEND_API_PROTO", "MAILERSEND_API_VERSION", "MAILERSEND_API_PATH"],
  },
  { source: "Laravel Telescope", markers: ["composer:laravel/telescope"], keys: ["TELESCOPE_*"] },
  { source: "Laravel Passport", markers: ["composer:laravel/passport"], keys: ["PASSPORT_*"] },
  { source: "Laravel Horizon", markers: ["composer:laravel/horizon"], keys: ["HORIZON_*"] },
  { source: "Laravel Pulse", markers: ["composer:laravel/pulse"], keys: ["PULSE_*"] },
  {
    source: "Laravel Nightwatch",
    markers: ["composer:laravel/nightwatch"],
    keys: ["NIGHTWATCH_*", "FORGE_DEPLOY_COMMIT", "LARAVEL_CLOUD_DEPLOY_UUID", "VAPOR_COMMIT_HASH"],
  },
  { source: "Laravel Debugbar", markers: ["composer:barryvdh/laravel-debugbar", "composer:fruitcake/laravel-debugbar"], keys: ["DEBUGBAR_*"] },
  { source: "Ignition", markers: ["composer:spatie/laravel-ignition", "composer:facade/ignition"], keys: ["IGNITION_*"] },
  {
    source: "Laravel Scout",
    markers: ["composer:laravel/scout"],
    keys: ["SCOUT_*", "ALGOLIA_APP_ID", "ALGOLIA_SECRET", "MEILISEARCH_HOST", "MEILISEARCH_KEY", "TYPESENSE_*", "TURBOPUFFER_*"],
  },
  { source: "Laravel Reverb", markers: ["composer:laravel/reverb"], keys: ["REVERB_*"] },
  { source: "Laravel Sanctum", markers: ["composer:laravel/sanctum"], keys: ["SANCTUM_STATEFUL_DOMAINS", "SANCTUM_TOKEN_PREFIX"] },
  { source: "ASP.NET Core", markers: ["dotnet"], keys: ["ASPNETCORE_*", "DOTNET_*", "Logging__*", "Kestrel__*", "AllowedHosts", "Serilog__*"] },
  { source: "Docker Compose", markers: ["compose"], keys: ["COMPOSE_*", "DOCKER_*"] },
  { source: "postgres image", markers: ["image:postgres", "image:postgis", "image:postgresql"], keys: ["POSTGRES_*", "PGDATA"] },
  { source: "mysql image", markers: ["image:mysql"], keys: ["MYSQL_*"] },
  { source: "mariadb image", markers: ["image:mariadb"], keys: ["MARIADB_*", "MYSQL_*"] },
  { source: "mongo image", markers: ["image:mongo"], keys: ["MONGO_INITDB_*"] },
  { source: "redis image", markers: ["image:redis", "image:valkey"], keys: ["REDIS_PASSWORD", "REDIS_ARGS"] },
  { source: "rabbitmq image", markers: ["image:rabbitmq"], keys: ["RABBITMQ_*"] },
  { source: "minio image", markers: ["image:minio"], keys: ["MINIO_*"] },
  { source: "pgadmin image", markers: ["image:pgadmin4"], keys: ["PGADMIN_*"] },
  { source: "keycloak image", markers: ["image:keycloak"], keys: ["KC_*", "KEYCLOAK_*"] },
  { source: "clickhouse image", markers: ["image:clickhouse-server"], keys: ["CLICKHOUSE_*"] },
  { source: "elasticsearch image", markers: ["image:elasticsearch"], keys: ["ELASTIC_*", "ES_JAVA_OPTS"] },
  { source: "mssql image", markers: ["image:mssql-server", "image:mssql/server", "image:azure-sql-edge"], keys: ["MSSQL_*", "ACCEPT_EULA", "SA_PASSWORD"] },
  { source: "grafana image", markers: ["image:grafana"], keys: ["GF_*"] },
  { source: "mailpit image", markers: ["image:mailpit"], keys: ["MP_*"] },
  { source: "n8n image", markers: ["image:n8n"], keys: ["N8N_*"] },
];

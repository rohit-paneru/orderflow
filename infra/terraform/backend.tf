terraform {
  required_version = ">= 1.7.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.31"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.14"
    }
  }

  # Remote state with S3 encryption + DynamoDB state locking prevents
  # concurrent `terraform apply` race conditions in team CI/CD pipelines.
  # Uncomment and replace bucket/table names after bootstrapping state storage:
  # backend "s3" {
  #   bucket         = "orderflow-terraform-state-prod"
  #   key            = "eks/terraform.tfstate"
  #   region         = "us-east-1"
  #   dynamodb_table = "orderflow-terraform-locks"
  #   encrypt        = true
  # }
}

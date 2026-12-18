variable "aws_region" {
  description = "AWS region to deploy infrastructure into"
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Project prefix for all cloud resources"
  type        = string
  default     = "orderflow"
}

variable "environment" {
  description = "Deployment environment (dev, prod)"
  type        = string
  default     = "dev"
}

variable "vpc_cidr" {
  description = "CIDR block for the VPC"
  type        = string
  default     = "10.20.0.0/16"
}

variable "availability_zones" {
  description = "List of availability zones for multi-AZ high availability"
  type        = list(string)
  default     = ["us-east-1a", "us-east-1b"]
}

variable "kubernetes_version" {
  description = "EKS Kubernetes control plane version"
  type        = string
  default     = "1.30"
}

variable "node_instance_types" {
  description = "EC2 instance types for EKS managed node group"
  type        = list(string)
  default     = ["t3.medium"]
}

variable "node_min_size" {
  description = "Minimum worker nodes in managed node group"
  type        = number
  default     = 2
}

variable "node_max_size" {
  description = "Maximum worker nodes in managed node group"
  type        = number
  default     = 5
}

variable "node_desired_size" {
  description = "Desired worker nodes in managed node group"
  type        = number
  default     = 2
}

variable "install_platform_addons" {
  description = "Whether Terraform installs ArgoCD and kube-prometheus-stack Helm charts"
  type        = bool
  default     = true
}

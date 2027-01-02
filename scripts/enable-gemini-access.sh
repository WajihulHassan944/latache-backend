#!/usr/bin/env bash
# Lets the backend VM call Gemini. Run once in Google Cloud Shell as a project owner or editor.
# The API is down while the VM restarts. The fixed IP address and the disk are kept.
set -euo pipefail
PROJECT=latache-506910
ZONE=europe-west1-d
VM=latache-backend

ACCOUNT=$(gcloud compute instances describe "$VM" --project "$PROJECT" --zone "$ZONE" --format='value(serviceAccounts[0].email)')
echo "This stops $VM, gives it the cloud-platform scope and starts it again."
read -r -p "Continue? (yes/no) " answer
[ "$answer" = yes ] || exit 1

gcloud compute disks snapshot "$VM" --project "$PROJECT" --zone "$ZONE" --snapshot-names "before-gemini-$(date +%Y%m%d-%H%M)"
# Start it again even if changing the scope fails.
trap 'gcloud compute instances start "$VM" --project "$PROJECT" --zone "$ZONE"' EXIT
gcloud compute instances stop "$VM" --project "$PROJECT" --zone "$ZONE"
gcloud compute instances set-service-account "$VM" --project "$PROJECT" --zone "$ZONE" --service-account "$ACCOUNT" --scopes cloud-platform

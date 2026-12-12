#!/usr/bin/env bash
set -euo pipefail

repository=$GITHUB_REPOSITORY
fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

gh api "repos/$repository/immutable-releases" | jq -e '.enabled == true' >/dev/null ||
    fail "Enable immutable releases before publishing."

for environment in release-signing release-publishing; do
    gh api "repos/$repository/environments/$environment" |
        jq -e 'any(.protection_rules[]; .type == "required_reviewers" and (.reviewers | length > 0))
            and .deployment_branch_policy.custom_branch_policies == true' >/dev/null ||
        fail "Configure required reviewers and a selected-branch policy for $environment."
    gh api "repos/$repository/environments/$environment/deployment-branch-policies" |
        jq -e '.total_count == 1 and .branch_policies[0].name == "main" and (.branch_policies[0].type // "branch") == "branch"' >/dev/null ||
        fail "$environment must allow deployments only from the main branch."
done

rulesets=$(gh api --paginate --slurp "repos/$repository/rulesets?includes_parents=true&per_page=100")
ids=$(jq -r '.[][] | select(.target == "tag" and .enforcement == "active") | .id' <<< "$rulesets")
protected=false
for id in $ids; do
    if gh api "repos/$repository/rulesets/$id" | jq -e '
        .conditions.ref_name as $refs |
        ($refs.include | any(. == "refs/tags/v*" or . == "~ALL")) and
        ($refs.exclude | length == 0) and
        ((["creation", "update", "deletion"] - [.rules[].type]) | length == 0)
    ' >/dev/null; then
        protected=true
        break
    fi
done
"$protected" || fail "An active tag ruleset must protect release tags from creation, updates and deletion."

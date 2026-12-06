/**
 * Hand-written queries with small nested pages. Linear meters requests *and*
 * query complexity (any single query over 10,000 points is refused), and
 * walking SDK objects costs one request per lazy relation. Page sizes here
 * keep each issues page well under the limit.
 */

export const ISSUE_PAGE = 25;
const NESTED = 20;

export const ORGANIZATION = /* GraphQL */ `
  query Org { organization { urlKey name } }
`;

export const USERS = /* GraphQL */ `
  query Users($after: String) {
    users(first: 100, after: $after, includeDisabled: true) {
      nodes { id name displayName email }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export const LABELS = /* GraphQL */ `
  query Labels($after: String) {
    issueLabels(first: 100, after: $after, includeArchived: true) {
      nodes { id name color description parent { name } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export const PROJECTS = /* GraphQL */ `
  query Projects($after: String) {
    projects(first: 50, after: $after, includeArchived: true) {
      nodes { name description targetDate status { type } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export const CYCLES = /* GraphQL */ `
  query Cycles($after: String) {
    cycles(first: 100, after: $after, includeArchived: true) {
      nodes { number name endsAt team { key } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const COMMENT_FIELDS = `id body createdAt user { id } botActor { name } parent { id }`;

// includeArchived: true — otherwise auto-archived closed issues silently drop out.
// It also returns *trashed* (deleted, in the 30-day grace period) issues, which
// are archived too; extract drops those via `trashed`.
export const ISSUES = /* GraphQL */ `
  query Issues($after: String, $filter: IssueFilter) {
    issues(first: ${ISSUE_PAGE}, after: $after, includeArchived: true, filter: $filter, orderBy: createdAt) {
      nodes {
        id identifier number title description url
        createdAt startedAt completedAt canceledAt archivedAt trashed
        priority estimate dueDate
        team { key }
        state { name type }
        creator { id }
        assignee { id }
        parent { id }
        project { name }
        cycle { number name }
        labels(first: ${NESTED}) { nodes { id } pageInfo { hasNextPage } }
        relations(first: ${NESTED}) { nodes { type relatedIssue { identifier } } pageInfo { hasNextPage } }
        comments(first: ${NESTED}) { nodes { ${COMMENT_FIELDS} } pageInfo { hasNextPage endCursor } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

/** Follow-up pages for the (rare) issue with more nested items than fit in the first page. */
export const ISSUE_COMMENTS = /* GraphQL */ `
  query IssueComments($id: String!, $after: String) {
    issue(id: $id) {
      comments(first: 100, after: $after) { nodes { ${COMMENT_FIELDS} } pageInfo { hasNextPage endCursor } }
    }
  }
`;

export const ISSUE_LABELS_AND_RELATIONS = /* GraphQL */ `
  query IssueExtras($id: String!) {
    issue(id: $id) {
      labels(first: 250) { nodes { id } }
      relations(first: 250) { nodes { type relatedIssue { identifier } } }
    }
  }
`;

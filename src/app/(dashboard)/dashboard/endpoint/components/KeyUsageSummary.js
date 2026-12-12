import PropTypes from "prop-types";

export function KeyUsageSummary({ usage }) {
  if (!usage) return null;
  return (
    <p className="mt-2 text-xs text-text-muted">
      Last 30 days: {usage.requests.toLocaleString()} requests · {usage.totalTokens.toLocaleString()} tokens
    </p>
  );
}

KeyUsageSummary.propTypes = {
  usage: PropTypes.shape({ requests: PropTypes.number.isRequired, totalTokens: PropTypes.number.isRequired }),
};

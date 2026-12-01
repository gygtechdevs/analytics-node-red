-- 004_prices.sql: versioned, append-only Meta message rates and the country -> market mapping.
--
-- No price is hardcoded here: rates only enter through the operator rate-card upload
-- (POST /costs/rate-cards). A new effective_from affects only later messages; a mistaken import is
-- superseded by a newer import, never edited or deleted (enforced by the triggers below).
-- Number 003 is reserved for model_usage_events (a later slice); the runner orders by name only.
--
-- Privacy: nothing here relates to individual people or numbers.

-- migrate:up

CREATE TABLE price_imports (
  id             bigserial   PRIMARY KEY,
  kind           text        NOT NULL CHECK (kind IN ('meta', 'bedrock')),
  source         text        NOT NULL CHECK (source IN ('upload', 'seed', 'price_list')),
  file_sha256    text        NOT NULL,
  filename       text        NOT NULL,
  currency       char(3)     NOT NULL CHECK (currency = 'USD'),
  effective_from date        NOT NULL,
  imported_by    text        NOT NULL,
  imported_at    timestamptz NOT NULL DEFAULT now(),
  row_count      integer     NOT NULL CHECK (row_count >= 0),
  UNIQUE (kind, file_sha256, effective_from)
);

CREATE TABLE wa_rates (
  import_id      bigint        NOT NULL REFERENCES price_imports (id),
  market         text          NOT NULL,
  category       text          NOT NULL CHECK (category IN ('marketing', 'utility', 'authentication', 'authentication_international', 'service')),
  currency       char(3)       NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  rate_usd       numeric(14, 8) NOT NULL CHECK (rate_usd >= 0),
  effective_from date          NOT NULL,
  PRIMARY KEY (import_id, market, category)
);

CREATE INDEX wa_rates_lookup_idx ON wa_rates (category, market, effective_from);

-- Append-only guard for both price tables (TRUNCATE is not row-level and stays available to tests).
CREATE FUNCTION prices_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: import a newer rate card instead of changing history', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER price_imports_append_only BEFORE UPDATE OR DELETE ON price_imports
  FOR EACH ROW EXECUTE FUNCTION prices_append_only();
CREATE TRIGGER wa_rates_append_only BEFORE UPDATE OR DELETE ON wa_rates
  FOR EACH ROW EXECUTE FUNCTION prices_append_only();

-- Country (ISO-3166 alpha-2, derived by the gateway from the destination calling code) -> the market
-- name used by Meta's rate card. Argentina is its own market; the "Rest of ..." names are Meta's
-- regional buckets. Best-effort seed: verify regional membership against the rate card in use.
-- A country that is not listed is priced as market 'Other' at read time (a NULL country is not
-- guessed: it stays "unknown"). Corrections ship as a new migration (migrations are immutable).
CREATE TABLE country_market (
  country char(2) PRIMARY KEY,
  market  text    NOT NULL
);

CREATE INDEX country_market_market_idx ON country_market (market);

-- Markets that are a single country.
INSERT INTO country_market (country, market)
SELECT code, 'Argentina' FROM unnest(ARRAY['AR']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Brazil' FROM unnest(ARRAY['BR']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Chile' FROM unnest(ARRAY['CL']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Colombia' FROM unnest(ARRAY['CO']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Egypt' FROM unnest(ARRAY['EG']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'France' FROM unnest(ARRAY['FR']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Germany' FROM unnest(ARRAY['DE']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'India' FROM unnest(ARRAY['IN']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Indonesia' FROM unnest(ARRAY['ID']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Israel' FROM unnest(ARRAY['IL']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Italy' FROM unnest(ARRAY['IT']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Malaysia' FROM unnest(ARRAY['MY']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Mexico' FROM unnest(ARRAY['MX']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Netherlands' FROM unnest(ARRAY['NL']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Nigeria' FROM unnest(ARRAY['NG']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Pakistan' FROM unnest(ARRAY['PK']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Peru' FROM unnest(ARRAY['PE']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Russia' FROM unnest(ARRAY['RU']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Saudi Arabia' FROM unnest(ARRAY['SA']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'South Africa' FROM unnest(ARRAY['ZA']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Spain' FROM unnest(ARRAY['ES']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Turkey' FROM unnest(ARRAY['TR']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'United Arab Emirates' FROM unnest(ARRAY['AE']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'United Kingdom' FROM unnest(ARRAY['GB']) AS code;

-- Multi-country markets.
INSERT INTO country_market (country, market)
SELECT code, 'North America' FROM unnest(ARRAY['US', 'CA']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Rest of Latin America' FROM unnest(ARRAY['BO', 'EC', 'PY', 'UY', 'VE', 'GY', 'SR', 'BZ', 'CR', 'SV', 'GT', 'HN', 'NI', 'PA', 'CU', 'DO', 'HT', 'JM', 'TT', 'BB', 'BS', 'AG', 'DM', 'GD', 'KN', 'LC', 'VC', 'AW', 'CW', 'SX']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Rest of Africa' FROM unnest(ARRAY['DZ', 'AO', 'BJ', 'BW', 'BF', 'BI', 'CM', 'CV', 'CF', 'TD', 'KM', 'CG', 'CD', 'CI', 'DJ', 'GQ', 'ER', 'SZ', 'ET', 'GA', 'GM', 'GH', 'GN', 'GW', 'KE', 'LS', 'LR', 'LY', 'MG', 'MW', 'ML', 'MR', 'MU', 'MA', 'MZ', 'NA', 'NE', 'RW', 'ST', 'SN', 'SC', 'SL', 'SO', 'SS', 'SD', 'TZ', 'TG', 'TN', 'UG', 'ZM', 'ZW']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Rest of Asia Pacific' FROM unnest(ARRAY['AU', 'NZ', 'JP', 'KR', 'CN', 'HK', 'TW', 'SG', 'TH', 'VN', 'PH', 'BD', 'LK', 'NP', 'KH', 'LA', 'MM', 'MN', 'BN', 'MO', 'MV', 'BT', 'AF', 'FJ', 'PG', 'WS', 'TO', 'VU', 'SB']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Rest of Central & Eastern Europe' FROM unnest(ARRAY['PL', 'CZ', 'SK', 'HU', 'RO', 'BG', 'UA', 'BY', 'MD', 'RS', 'HR', 'SI', 'BA', 'ME', 'MK', 'AL', 'LT', 'LV', 'EE', 'GE', 'AM', 'AZ']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Rest of Western Europe' FROM unnest(ARRAY['AT', 'BE', 'CH', 'DK', 'FI', 'IE', 'IS', 'LU', 'NO', 'PT', 'SE', 'AD', 'LI', 'MC', 'SM', 'VA', 'GR', 'CY', 'MT']) AS code;
INSERT INTO country_market (country, market)
SELECT code, 'Rest of Middle East' FROM unnest(ARRAY['BH', 'IQ', 'IR', 'JO', 'KW', 'LB', 'OM', 'PS', 'QA', 'SY', 'YE']) AS code;

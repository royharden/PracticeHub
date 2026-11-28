-- WP-025: fail closed. Dropping the column would erase signature evidence.
DO $preserve$
BEGIN
  RAISE EXCEPTION '0075 cannot be automatically rolled back: preserve esign request identity evidence';
END
$preserve$;

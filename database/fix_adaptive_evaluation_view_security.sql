-- View'un sahibinin değil, onu çağıran kullanıcının RLS izinlerini uygular.
ALTER VIEW public.adaptive_score_evaluation_live
  SET (security_invoker = true);

-- Remove the discontinued Background Remover from the public tools catalogue.
DELETE FROM tool_settings WHERE tool_key = 'background-remover';

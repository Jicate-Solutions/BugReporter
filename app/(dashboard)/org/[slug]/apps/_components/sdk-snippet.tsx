'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import toast from 'react-hot-toast';
import { maskApiKey, sdkSnippet } from '@/lib/utils/mask-api-key';

/**
 * The "SDK Integration" box. The key is masked on screen, like the API Key
 * field above it; "Show" reveals it, and Copy always copies the real,
 * ready-to-paste snippet.
 */
export function SdkSnippet({ apiKey }: { apiKey: string }) {
  const [showKey, setShowKey] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(sdkSnippet(apiKey));
      setCopied(true);
      toast.success('SDK snippet copied to clipboard!');
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
      toast.error('Failed to copy the snippet');
    }
  };

  return (
    <div className='mt-6 rounded-lg bg-blue-50 dark:bg-blue-950/20 p-4 border border-blue-200 dark:border-blue-900'>
      <div className='flex items-center justify-between gap-2 mb-2'>
        <h4 className='text-sm font-semibold text-blue-900 dark:text-blue-100'>
          SDK Integration
        </h4>
        <div className='flex gap-1'>
          <Button
            type='button'
            variant='ghost'
            size='sm'
            onClick={() => setShowKey(!showKey)}
            title={showKey ? 'Hide API key' : 'Show API key'}
            className='h-7 px-2 text-blue-900 dark:text-blue-100'
          >
            {showKey ? <EyeOff className='h-3.5 w-3.5' /> : <Eye className='h-3.5 w-3.5' />}
          </Button>
          <Button
            type='button'
            variant='ghost'
            size='sm'
            onClick={handleCopy}
            title='Copy snippet'
            className='h-7 px-2 text-blue-900 dark:text-blue-100'
          >
            {copied ? <Check className='h-3.5 w-3.5' /> : <Copy className='h-3.5 w-3.5' />}
          </Button>
        </div>
      </div>
      <p className='text-xs text-blue-800 dark:text-blue-200 mb-3'>
        Use this API key to integrate the bug reporter SDK into your application.
        Copy gives you the snippet with the real key.
      </p>
      <code className='block bg-blue-100 dark:bg-blue-950 text-blue-900 dark:text-blue-100 p-3 rounded text-xs overflow-x-auto whitespace-pre'>
        {sdkSnippet(showKey ? apiKey : maskApiKey(apiKey))}
      </code>
    </div>
  );
}

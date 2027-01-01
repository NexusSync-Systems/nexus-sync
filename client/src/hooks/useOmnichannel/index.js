/**
 * useOmnichannel - React hook for omnichannel communication
 * Provides unified interface to manage messages across channels
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import {
  CommunicationService,
  WhatsAppAdapter,
  SMSAdapter,
  WebChatAdapter
} from '../../services/communication';

export const useOmnichannel = (config = {}) => {
  const [channels, setChannels] = useState({});
  const [messages, setMessages] = useState([]);
  const [conversations, setConversations] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const commServiceRef = useRef(null);
  const configRef = useRef(config);

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  // Initialize communication service
  useEffect(() => {
    let service = null;
    try {
      const initialConfig = configRef.current || {};
      service = new CommunicationService(initialConfig);
      
      const adapterFactories = {
        whatsapp: (channelConfig) => new WhatsAppAdapter(channelConfig),
        sms: (channelConfig) => new SMSAdapter(channelConfig),
        webchat: (channelConfig) => new WebChatAdapter(channelConfig)
      };

      Object.entries(adapterFactories).forEach(([channelName, createAdapter]) => {
        const channelConfig = initialConfig[channelName];
        if (channelConfig?.enabled === true) {
          service.registerAdapter(channelName, createAdapter(channelConfig));
        }
      });

      // Connect explicitly enabled adapters. Missing credentials should be visible as disconnected.
      Object.entries(initialConfig).forEach(async ([channelName, channelConfig]) => {
        if (channelConfig?.enabled === true && ['whatsapp', 'sms', 'webchat'].includes(channelName)) {
          try {
            const adapter = service.getAdapter(channelName);
            await adapter.connect();
            setChannels(prev => ({
              ...prev,
              [channelName]: { connected: true, ...channelConfig }
            }));
          } catch (err) {
            console.warn(`Failed to connect ${channelName}:`, err);
            setChannels(prev => ({
              ...prev,
              [channelName]: { connected: false, error: err.message }
            }));
          }
        }
      });

      // Register message handler
      service.onMessage(async (message) => {
        setMessages(prev => [...prev, message]);
      });

      // Register event listeners
      service.on('messageSent', () => {});

      service.on('messageError', (data) => {
        setError(data.error);
      });

      commServiceRef.current = service;
    } catch (err) {
      setError(err);
      console.error('Omnichannel initialization error:', err);
    }

    return () => {
      // Cleanup uses the local service instance captured for this effect
      if (service) {
        Object.keys(configRef.current || {}).forEach(channelName => {
          const adapter = service.getAdapter(channelName);
          adapter?.disconnect?.();
        });
      }
    };
  }, []); // Run only once on mount to prevent infinite loops

  /**
   * Send message through specific channel
   */
  const sendMessage = useCallback(async (channelType, message) => {
    if (!commServiceRef.current) {
      throw new Error('Communication service not initialized');
    }

    setIsLoading(true);
    try {
      const result = await commServiceRef.current.sendMessage(channelType, message);
      setMessages(prev => [...prev, { ...message, ...result }]);
      return result;
    } catch (_err) {
      setError(_err);
      throw _err;
    } finally {
      setIsLoading(false);
    }
  }, []);

  /**
   * Get conversation from specific channel
   */
  const getConversation = useCallback(async (channelType, conversationId) => {
    if (!commServiceRef.current) {
      throw new Error('Communication service not initialized');
    }

    setIsLoading(true);
    try {
      const conversation = await commServiceRef.current.getConversation(
        channelType,
        conversationId
      );
      return conversation;
    } catch (_err) {
      setError(_err);
      throw _err;
    } finally {
      setIsLoading(false);
    }
  }, []);

  /**
   * Get all conversations for contact
   */
  const getConversations = useCallback(async (channelType, contactId) => {
    if (!commServiceRef.current) {
      throw new Error('Communication service not initialized');
    }

    setIsLoading(true);
    try {
      const convs = await commServiceRef.current.getConversations(
        channelType,
        contactId
      );
      setConversations(prev => [
        ...prev.filter(c => c.channel !== channelType),
        ...convs
      ]);
      return convs;
    } catch (_err) {
      setError(_err);
      throw _err;
    } finally {
      setIsLoading(false);
    }
  }, []);

  /**
   * Get channel statistics
   */
  const getChannelStats = useCallback(async (channelType) => {
    if (!commServiceRef.current) {
      return null;
    }

    try {
      return await commServiceRef.current.getChannelStats(channelType);
    } catch (_err) {
      console.error('Error getting channel stats:', _err);
      return null;
    }
  }, []);

  /**
   * Mark message as read
   */
  const markAsRead = useCallback(async (channelType, messageId, conversationId) => {
    if (!commServiceRef.current) {
      throw new Error('Communication service not initialized');
    }

    try {
      return await commServiceRef.current.markAsRead(
        channelType,
        messageId,
        conversationId
      );
    } catch (_err) {
      setError(_err);
      throw _err;
    }
  }, []);

  /**
   * Filter messages by channel
   */
  const getChannelMessages = useCallback((channelType) => {
    return messages.filter(msg => msg.channel === channelType);
  }, [messages]);

  /**
   * Filter conversations by channel
   */
  const getChannelConversations = useCallback((channelType) => {
    return conversations.filter(conv => conv.channel === channelType);
  }, [conversations]);

  return {
    // State
    channels,
    messages,
    conversations,
    isLoading,
    error,
    
    // Methods
    sendMessage,
    getConversation,
    getConversations,
    getChannelStats,
    markAsRead,
    getChannelMessages,
    getChannelConversations,
    
    // Service reference (advanced usage)
    service: commServiceRef.current
  };
};

export default useOmnichannel;
